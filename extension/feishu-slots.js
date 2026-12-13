(function(root){
  'use strict';
  const clean=v=>String(v??'').trim();
  const META='链接元信息',MODE='completeRows',BASE=['完整名称','专服','记录类型','状态','排序','游戏备注',META];
  const slot=name=>{const m=/^链接([1-9]\d*)$/.exec(name);return m&&Number(m[1])<=10000?m:null;};
  const slotNames=names=>names.filter(n=>slot(n)).sort((a,b)=>Number(slot(a)[1])-Number(slot(b)[1]));
  const csv=spec=>'\uFEFF'+[spec.headers,...spec.rows.map(row=>spec.headers.map(name=>row[name]??''))].map(values=>values.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(',')).join('\r\n');
  // 两张表共同决定游戏归属、别名和后台 ID。预览、导入核对和最终复读都比较同一份内容。
  const fingerprint=(library,settings)=>JSON.stringify([library,settings].map(t=>[
    t.id,t.schema,t.ids.map((id,i)=>[id,Object.entries(t.rows[i]).sort(([a],[b])=>a.localeCompare(b))])
  ]));
  const categories=()=>root.WorkToolFeishu.COMPACT_CATEGORIES;
  const urlKey=url=>root.WorkToolSourceCompare?.urlKey(url)||new URL(url).href;
  const signature=e=>JSON.stringify([e.field,clean(e.name),e.url?urlKey(e.url):'',clean(e.note)]);
  const fields=table=>slotNames(Object.values(table.fieldMap||{}).map(f=>f.name));
  function detect(table){
    const names=Object.values(table.fieldMap||{}).map(f=>f.name),slots=slotNames(names);
    if(!slots.length&&!names.includes(META))return null;
    if(names.some(n=>/^链接\d+$/.test(n)&&!slot(n)))throw Error('横排链接列编号无效，请使用链接1、链接2等连续正整数编号');
    const missing=BASE.filter(n=>!names.includes(n));
    if(missing.length||!slots.length)throw Error('横排链接库缺少字段：'+[...missing,...(!slots.length?['链接1']:[])].join('、'));
    for(const f of Object.values(table.fieldMap))if((slot(f.name)||f.name===META)&&f.type!==1)throw Error('横排字段「'+f.name+'」必须是多行文本');
    return slots;
  }
  function parse(text,where='链接单元格'){
    const lines=clean(text).split(/\r?\n/).map(clean);
    if(!lines.some(Boolean))return null;
    let name,url,note;
    if(lines.length===1){const p=lines[0].split('|').map(clean);if(p.length<2)throw Error(where+' 请填写名称和完整网址');[name,url]=p;note=p.slice(2).join(' | ');}
    else{[name,url]=lines;note=lines.slice(2).join('\n').replace(/^备注[：:]\s*/,'');}
    if(!name||!url)throw Error(where+' 缺少链接名称或完整网址');
    let u;try{u=new URL(url);}catch{throw Error(where+' 的网址无效');}
    if(!/^https?:$/.test(u.protocol)||/\s/.test(url))throw Error(where+' 只支持完整 HTTP(S) 网址');
    if(lines.length>2&&!/^备注[：:]/.test(lines[2])&&/https?:\/\//i.test(note||''))throw Error(where+' 检测到第二个网址，请每格只放一条链接');
    return {name,url,note:clean(note)};
  }
  const text=e=>[e.name,e.url,...(e.note?['备注：'+e.note]:[])].join('\n');
  function items(row,index=0){
    let meta={version:1,entries:[]};
    if(clean(row[META])){try{meta=JSON.parse(row[META]);}catch{throw Error('横排第'+(index+1)+'行的链接元信息损坏');}
      if(meta.version!==1||!Array.isArray(meta.entries)||meta.entries.some(e=>!e||!slot(e.slot)||typeof e.name!=='string'||typeof e.url!=='string'||!/^https?:\/\//i.test(e.url)||!categories().includes(e.category))||new Set(meta.entries.map(e=>e.slot)).size!==meta.entries.length)throw Error('横排第'+(index+1)+'行的链接元信息格式不支持');}
    return slotNames(Object.keys(row)).flatMap(name=>{
      const e=parse(row[name],'第'+(index+1)+'行「'+name+'」');if(!e)return [];
      const same=x=>x&&typeof x.url==='string'&&x.name===e.name&&urlKey(x.url)===urlKey(e.url);
      const prior=meta.entries.find(x=>x.slot===name&&same(x))||meta.entries.find(same)||meta.entries.find(x=>x?.slot===name&&x.name===e.name);
      return [{...e,field:categories().includes(prior?.category)?prior.category:'其他'}];
    });
  }
  function compact(row,index=0){
    const out={...row};for(const f of categories())out[f]='';
    for(const e of items(row,index))out[e.field]+=(out[e.field]?'\n':'')+FLine(e);
    return out;
  }
  function expand(rows,settings){
    return rows.flatMap((row,index)=>{
      // 复用旧结构的身份、公共行和备注校验；链接本身按编号格顺序读取，保留原始名称、网址及多行备注。
      const validated=root.WorkToolFeishu.expandCompact([compact(row,index)],settings),base=validated[0];
      return [...items(row,index).map(e=>({...base,'记录类型':clean(row['记录类型'])||'游戏链接','类别':e.field,'链接名称':e.name,'URL':e.url,'备注':e.note})),...validated.filter(e=>e['记录类型']==='游戏备注')];
    });
  }
  function fromCompact(row){
    return categories().flatMap(field=>clean(row[field]).split(/\r?\n/).filter(Boolean).map(ln=>{
      const p=ln.split('|').map(clean);const [name,url,note]=p.length===1?[field,p[0],'']:[p[0],p[1],p.slice(2).join(' | ')];
      return {field,name,url,note};
    }));
  }
  function pack(row,names){
    const links=fromCompact(row);if(links.length>names.length)throw Error('横排链接列不足，需要 '+links.length+' 列');
    // 精简格式只供比较。重排、补元信息或改动相邻格时，沿用内容相同的原格，保留备注换行。
    const previous=items(row);
    for(const e of links){
      const i=previous.findIndex(p=>p.field===e.field&&urlKey(p.url)===urlKey(e.url)&&
        clean(p.name)===e.name&&clean(p.note).replace(/\s+/g,' ')===e.note.replace(/\s+/g,' '));
      if(i!==-1)Object.assign(e,previous.splice(i,1)[0]);
    }
    const out=Object.fromEntries(Object.entries(row).filter(([k])=>!categories().includes(k)&&!slot(k)&&k!==META));
    const entries=[];
    names.forEach((name,i)=>{const e=links[i];out[name]=e?text(e):'';if(e)entries.push({slot:name,name:e.name,url:e.url,category:e.field});});
    out[META]=JSON.stringify({version:1,entries});return out;
  }
  // 显式专服行是完整集合；共用行保留为没有显式行时的后备。
  function complete(groups){
    const C=root.WorkToolCore;
    for(const g of groups.values()){
      const ordered=[...g.items].sort((a,b)=>[...categories(),'游戏备注'].indexOf(a.field)-[...categories(),'游戏备注'].indexOf(b.field));
      const unique=xs=>[...new Map(xs.map(e=>[signature(e),e])).values()];
      const shared=unique(ordered.filter(e=>e.scope.shared)),rows=[];
      if(shared.length)rows.push({scope:{shared:true,keys:[]},items:shared});
      const merged=new Map();
      for(const token of g.tokens){
        const k=C.serverKey(token),all=unique(ordered.filter(e=>e.scope.shared||e.scope.keys.includes(k)));
        if(!all.length)continue;
        const sig=JSON.stringify(all.map(signature).sort());
        if(!merged.has(sig))merged.set(sig,{scope:{shared:false,keys:[]},items:all});
        const target=merged.get(sig);if(!target.scope.keys.includes(k))target.scope.keys.push(k);
      }
      for(const target of merged.values())target.scope.keys.sort();
      g.rows=[...rows,...merged.values()];
    }
    return groups;
  }
  function mark(data){for(const game of data.games)for(const v of Object.values(game.versions))v.serverMode=MODE;return data;}
  function migrate(rows,settings){
    const F=root.WorkToolFeishu,C=root.WorkToolCore,groups=new Map();
    rows.forEach((row,index)=>{
      const key=JSON.stringify([clean(row['完整名称']),clean(row['记录类型'])||'游戏链接',clean(row['状态'])||'启用']);
      if(!groups.has(key))groups.set(key,{rows:[],items:[],tokens:[],base:{...row}});
      const g=groups.get(key);g.rows.push(row);
      const shared=C.isShared(row['专服']),tokens=shared?[]:C.splitServers(row['专服']);
      for(const t of tokens)if(!g.tokens.some(x=>C.serverKey(x)===C.serverKey(t)))g.tokens.push(t);
      const expanded=F.expandCompact([row],settings);
      for(const e of expanded)g.items.push({field:e['记录类型']==='游戏备注'?'游戏备注':e['类别'],name:e['链接名称'],url:e['URL'],note:e['备注'],scope:{shared,keys:tokens.map(C.serverKey)},origins:[]});
    });
    const output=[];
    for(const g of groups.values()){
      const originals=[...g.rows];complete(new Map([['group',g]]));
      for(const target of g.rows){
        const row={...g.base,'专服':target.scope.shared?'':g.tokens.filter(t=>target.scope.keys.includes(C.serverKey(t))).join('/')};
        for(const f of [...categories(),'游戏备注'])row[f]='';
        for(const e of target.items)row[e.field]+=(row[e.field]?'\n':'')+(e.field==='游戏备注'?[e.name,e.note].filter(Boolean).join(' | '):FLine(e));
        for(const f of ['来源','核对说明'])row[f]=[...new Set(originals.map(r=>clean(r[f])).filter(Boolean))].join('\n');
        const orders=originals.map(r=>clean(r['排序'])).filter(Boolean).map(Number).filter(Number.isFinite);row['排序']=orders.length?String(Math.min(...orders)):'';
        output.push(row);
      }
    }
    const count=Math.max(1,...output.map(r=>fromCompact(r).length));
    const names=Array.from({length:count},(_,i)=>'链接'+(i+1));
    return {headers:['完整名称','专服',...names,'游戏备注','记录类型','状态','排序','来源','核对说明',META],rows:output.map(r=>pack(r,names)),slots:names};
  }
  const FLine=e=>[clean(e.name).replace(/[|\r\n]+/g,' / '),clean(e.url).replace(/\|/g,'%7C'),clean(e.note).replace(/[\r\n]+/g,' ')].filter(Boolean).join(' | ');
  function audit(before,after,settings){
    const F=root.WorkToolFeishu,C=root.WorkToolCore,a=F.payload(F.expandCompact(before,settings),settings).data,b=mark(F.payload(expand(after,settings),settings).data);
    const semantic=(v,label)=>{const r=C.filterServer(v,label);return JSON.stringify({links:r.links.map(e=>JSON.stringify([e.category,e.name,urlKey(e.url),e.note])).sort(),notes:r.notes.map(([,t])=>t).sort(),loginHints:r.loginHints.sort()});};
    for(const game of a.games){const next=b.games.find(g=>g.name===game.name);if(!next)throw Error('迁移遗漏游戏：'+game.name);
      for(const [full,v]of Object.entries(game.versions)){
        const target=next.versions[full];if(!target)throw Error('迁移遗漏版本：'+full);
        const scopes=[...new Set([...v.links.map(e=>e.server),...v.notes.map(e=>e[0])].flatMap(C.splitServers).filter(s=>!C.isShared(s)))];
        for(const s of ['',...scopes,'迁移核对未知专服'])if(semantic(v,s?'（'+s+'）':'')!==semantic(target,s?'（'+s+'）':''))throw Error('迁移后链接或备注不一致：'+full+' / '+(s||'未选专服'));
      }
    }
    if(a.games.length!==b.games.length||JSON.stringify(a.public)!==JSON.stringify(b.public))throw Error('迁移后游戏或公共链接不一致');
    return {games:a.games.length,versions:a.games.reduce((n,g)=>n+Object.keys(g.versions).length,0),beforeRows:before.length,afterRows:after.length,equivalent:true};
  }
  const api={META,MODE,BASE,slot,slotNames,csv,fingerprint,fields,detect,parse,text,items,compact,expand,fromCompact,pack,complete,mark,migrate,audit};
  root.WorkToolFeishuSlots=api;if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(globalThis);
