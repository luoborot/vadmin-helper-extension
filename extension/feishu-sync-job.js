(function(root){
  'use strict';
  // 写入任务：清单、预期内容、recordId、signature 及请求载荷在提交前存入 IndexedDB；
  // 后台串行执行，内存互斥加事务领取执行权；结果未知时按 recordId 读回，不另建记录。
  const F=root.WorkToolFeishu,Y=root.WorkToolFeishuSync,W=root.WorkToolFeishuWrite;
  const KEEP=5,LEASE=30000,RESEND=[1000,3000],READBACK=[0,800,2000,4000];
  const FINAL=new Set(['verified','existing','failed','conflict','blocked','skipped','cancelled','unknown']);
  const UNRESOLVED=['prepared','sending','unknown'];
  const settle=(r,ok,fail)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error);};
  function idbStore(name='work-tool-feishu-sync'){
    let opening;
    const open=()=>opening||(opening=new Promise((ok,fail)=>{const r=indexedDB.open(name,1);r.onupgradeneeded=()=>r.result.createObjectStore('jobs',{keyPath:'id'});settle(r,ok,fail);}));
    const read=async(method,arg)=>{const db=await open();return new Promise((ok,fail)=>settle(db.transaction('jobs').objectStore('jobs')[method](arg),ok,fail));};
    const write=async fn=>{const db=await open();return new Promise((ok,fail)=>{const t=db.transaction('jobs','readwrite');let out,error;try{out=fn(t.objectStore('jobs'),e=>{error=e;t.abort();});}catch(e){error=e;t.abort();}t.oncomplete=()=>ok(out);t.onabort=t.onerror=()=>fail(error||t.error);});};
    return {
      get:id=>read('get',id),list:()=>read('getAll'),
      put:job=>write(s=>{s.put(job);}),delete:id=>write(s=>{s.delete(id);}),
      // 同一事务内读出、判断并写回：fn 必须同步，抛错则整笔放弃。
      update:(id,fn)=>write((s,abort)=>{let out;const g=s.get(id);g.onsuccess=()=>{try{out=fn(g.result);s.put(out);}catch(e){abort(e);}};return {get value(){return out;}};}).then(r=>r.value)
    };
  }
  function memoryStore(){
    const jobs=new Map(),copy=v=>v==null?v:structuredClone(v);
    return {get:async id=>copy(jobs.get(id)),list:async()=>[...jobs.values()].map(copy),put:async job=>{jobs.set(job.id,copy(job));},delete:async id=>{jobs.delete(id);},
      update:async(id,fn)=>{const out=fn(copy(jobs.get(id)));jobs.set(id,copy(out));return copy(out);}};
  }
  const DONE=['verified','existing'];
  const hasUnknown=job=>job.state==='done'&&job.ops.some(o=>o.state==='unknown');
  const unfinished=job=>['running','paused'].includes(job.state)||hasUnknown(job);
  // 按原始字段和记录重建预览，不存第二份业务数据。旧版本的备份也能做勾选校验。
  function snapshotTables(snapshot){
    const restore=t=>({
      ids:t.ids,table:{fieldMap:t.fields},
      rows:t.ids.map(id=>Object.fromEntries(Object.entries(t.fields).map(([fid,f])=>[f.name,F.cellValue(t.records[id][fid],f)])))
    });
    const library=restore(snapshot.library);
    library.layout=root.WorkToolFeishuSlots.detect(library.table)?'slots':'compact';
    return {library,settings:restore(snapshot.settings)};
  }
  function gameState(g,ops){
    const mine=ops.filter(o=>o.game===g.key),states=mine.map(o=>o.state);
    if(!g.selected)return 'excluded';
    if(states.every(s=>DONE.includes(s)))return 'done';
    if(states.some(s=>['failed','conflict','blocked','unknown'].includes(s)))return 'problem';
    if(states.some(s=>s==='skipped'))return 'skipped';
    if(states.some(s=>s==='cancelled'))return 'cancelled';
    return 'pending';
  }
  function summary(job,running=false){
    if(!job)return null;
    const ops=job.ops,errors=key=>[...new Set(ops.filter(o=>o.game===key&&o.error).map(o=>o.error))];
    return {id:job.id,state:job.state,phase:job.phase,running,createdAt:job.createdAt,updatedAt:job.updatedAt,source:job.target.source,sheet:job.target.sheet.source,
      libraryURL:job.target.source+'?table='+job.target.tables.library.id,pause:job.pause||null,cache:job.cache||null,error:job.error||'',
      warnings:job.plan.warnings||[],
      fieldChanges:(job.schemaOps||[]).map(o=>({name:o.name,state:o.state})),
      games:job.plan.games.map(g=>({key:g.key,full:g.full,from:g.from||'',kind:g.kind,selected:g.selected,merged:g.merged,added:g.added,removed:g.removed,servers:g.servers,edited:g.edited,
        ops:ops.filter(o=>o.game===g.key).length,state:gameState(g,ops),errors:errors(g.key)})),
      done:{verified:ops.filter(o=>DONE.includes(o.state)).length,total:ops.filter(o=>o.state!=='cancelled').length,
        failed:ops.filter(o=>['failed','conflict','blocked'].includes(o.state)).length,unknown:ops.filter(o=>o.state==='unknown').length,skipped:ops.filter(o=>o.state==='skipped').length,
        pending:ops.filter(o=>!FINAL.has(o.state)).length}};
  }
  function create(deps){
    const {store=idbStore(),chrome,getConfig,refresh,readSheet,notify=async()=>{},channel=opts=>W.channel(chrome,opts),
      readTables=F.readTables,readTable=F.readTable,sleep=ms=>new Promise(r=>setTimeout(r,ms)),now=Date.now,owner=crypto.randomUUID()}=deps;
    let active=null,activeId=null,preparing=false;
    const newest=(a,b)=>(b.sequence||0)-(a.sequence||0)||b.createdAt-a.createdAt;
    const latest=async()=>{
      const jobs=(await store.list()).sort(newest);
      return jobs.find(unfinished)||jobs[0]||null;
    };
    async function save(job){
      job.updatedAt=now();job.owner={id:owner,at:job.updatedAt};
      const saved=await store.update(job.id,cur=>{if(cur?.owner?.id&&cur.owner.id!==owner)throw Error('任务已由其他执行者接管');return job;});
      await notify(summary(saved,activeId===job.id));return saved;
    }
    async function claim(id,states,skip){
      const job=await store.update(id,job=>{
        if(!job)throw Error('写入任务不存在，请重新对比');
        // 已完成但仍有结果未知的行，可再次恢复核查。
        const recheck=hasUnknown(job)&&states.includes('paused');
        if(!states.includes(job.state)&&!recheck)throw Error(job.state==='done'?'该任务已完成':job.state==='cancelled'?'该任务已放弃':'该任务当前不能执行');
        if(job.owner&&job.owner.id!==owner&&now()-job.owner.at<LEASE)throw Error('该任务刚由另一个执行者处理，请 30 秒后再点“恢复”');
        // Initial start (never on resume/recheck): resolve final selection from explicit skip list or default g.selected,
        // cancel ops of unselected games and validate resulting link usability before any network write.
        if(job.state==='ready'){
          const excluded=Array.isArray(skip)?skip:job.plan.games.filter(g=>!g.selected).map(g=>g.key);
          for(const g of job.plan.games)g.selected=!excluded.includes(g.key);
          if(!job.plan.games.some(g=>g.selected))throw Error('没有勾选任何游戏');
          for(const o of job.ops)if(!job.plan.games.find(g=>g.key===o.game)?.selected)o.state='cancelled';
          const selected=job.ops.filter(o=>o.state!=='cancelled');
          try{Y.simulate({ops:selected},snapshotTables(job.snapshot));}
          catch(e){throw Error('当前勾选会使链接库不可用，请调整选择：'+e.message);}
        }
        return {...job,state:'running',phase:'写入',pause:null,owner:{id:owner,at:now()}};
      });
      await notify(summary(job,true));return job;
    }
    async function prepareInner(url){
      if(active)throw Error('已有写入任务正在执行');
      const jobs=await store.list();
      if(jobs.some(unfinished))throw Error('有未完成或结果未知的写入任务，请先恢复核查或确认放弃后再重新对比');
      const config=await getConfig();if(!config.url)throw Error('请先在数据管理配置飞书链接库地址');
      const [sheet,lib]=await Promise.all([readSheet(url),readTables(config,{requireCompact:true})]);
      // 原表有无法解析的图片/附件单元格时名单可能缺游戏，不能据缺失推断下架或待核对。
      if(sheet.complete===false)throw Error('原表读取不完整：游戏名或专服列存在无法识别的图片/附件单元格，无法核对完整游戏名单。请先核对原表中的图片和附件单元格内容，确认完整后重新对比。');
      const stamp=new Date(now()).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai'});
      const plan=Y.plan({sheet,library:lib.library,settings:lib.settings,stamp});
      Y.simulate(plan,{sheet,library:lib.library,settings:lib.settings});
      const snapshot=t=>({id:t.id,name:t.name,schema:t.schema,fields:t.table.fieldMap,views:t.table.viewMap,ids:t.ids,records:t.table.recordMap,rev:t.table.latestCSRev});
      const job={id:crypto.randomUUID(),sequence:Math.max(0,...jobs.map(j=>j.sequence||0))+1,createdAt:now(),updatedAt:now(),state:plan.ops.length?'ready':'done',phase:plan.ops.length?'待确认':'无需写入',member:now(),
        target:{configUrl:config.url,configRevision:config.revision,sheet:{source:sheet.source,sheetId:sheet.sheetId},origin:lib.origin,base:lib.base,source:lib.source,
          tables:{library:{id:lib.library.id,schema:lib.library.schema},settings:{id:lib.settings.id,schema:lib.settings.schema}}},
        plan:{counts:plan.counts,warnings:[...(sheet.warnings||[]),...plan.warnings],
          // Safe default: leave link-reducing or whole-game-removal changes unchecked until the user explicitly opts in.
          games:plan.games.map(({ops,...g})=>({...g,selected:g.kind!=='remove'&&!(g.removed&&g.removed.length)}))},
        ops:plan.ops.map(o=>({...o,recordId:o.recordId||W.recordId(),state:'pending',resends:0,dependsOn:o.dependsOn||[]})),
        schemaOps:(plan.fieldChanges||[]).map(f=>({...f,fieldId:W.fieldId(),signature:crypto.randomUUID(),state:'pending',resends:0})),
        snapshot:{library:snapshot(lib.library),settings:snapshot(lib.settings)},pause:null,cache:null};
      // 新预览读取或模拟失败时仍保留上一次待确认清单。
      for(const j of jobs.filter(j=>j.state==='ready'))await store.update(j.id,current=>{
        if(current.state!=='ready')throw Error('上次写入任务已发生变化，请检查任务状态');
        return {...current,state:'cancelled',phase:'已取消',ops:current.ops.map(o=>({...o,state:'cancelled'}))};
      });
      await store.put(job);
      const done=(await store.list()).filter(j=>['done','cancelled'].includes(j.state)&&!unfinished(j)&&j.id!==job.id).sort(newest);
      for(const old of done.slice(KEEP-1))await store.delete(old.id);
      await notify(summary(job));return summary(job);
    }
    function start(id,states,skip){
      if(preparing)throw Error('正在对比，请稍候');
      if(active)throw Error('已有写入任务正在执行');
      activeId=id;
      const run=(async()=>{try{await claim(id,states,skip);}catch(e){activeId=null;throw e;}})();
      active=run.then(()=>execute(id)).catch(()=>{}).finally(()=>{active=null;activeId=null;});
      return run.then(async()=>summary(await store.get(id),true));
    }
    async function execute(id){
      let job=await store.get(id),ch=null;
      const src={origin:job.target.origin,token:job.target.base};
      const pause=async(reason,message)=>{job.state='paused';job.phase='已暂停';job.pause={reason,message,at:now()};await save(job);return 'pause';};
      async function fresh(){
        const lib=await readTables({url:job.target.source},{requireCompact:true});
        const t=job.target.tables;
        if(lib.base!==job.target.base||lib.library.id!==t.library.id||lib.settings.id!==t.settings.id)throw Object.assign(Error('飞书目标表已变化，任务已暂停；恢复时不会切换写入目标'),{pause:'target'});
        if(lib.library.schema!==t.library.schema||lib.settings.schema!==t.settings.schema)throw Object.assign(Error('飞书表字段结构已变化，任务已暂停，请重新对比'),{pause:'schema'});
        return lib;
      }
      async function verify(op,delays=READBACK){
        const tableId=job.target.tables[op.table].id;
        for(const ms of delays){
          if(ms)await sleep(ms);
          const {table}=await readTable(src,tableId);
          const record=table.recordMap?.[op.recordId];
          if(record){
            const bad=Y.mismatches(record,op.values,table.fieldMap);if(!bad.length)return {state:'match'};
            // 修改：格子仍是旧值，等同于未生效。
            if(op.old&&!Y.mismatches(record,op.old,table.fieldMap).length)continue;
            return {state:'mismatch',fields:bad};
          }
        }
        return {state:'absent'};
      }
      async function ensureFields(){
        const needed=(job.schemaOps||[]).filter(f=>job.ops.some(o=>job.plan.games.find(g=>g.key===o.game)?.selected&&o.table==='library'&&Object.hasOwn(o.values,f.name)));
        for(const op of needed){
          // 已核实的列已在预期结构中。先核查下一列是否已落库，再由 fresh 复核整个结构。
          if(op.state==='verified')continue;
          job.phase='新增链接列';
          const read=()=>readTable(src,job.target.tables.library.id);
          async function inspect(){
            const {table}=await read(),field=table.fieldMap?.[op.fieldId];
            if(field){
              if(field.name!==op.name||field.type!==1)throw Error('新增链接列的字段定义与预期不一致');
              const before={...table,fieldMap:{...table.fieldMap}};delete before.fieldMap[op.fieldId];
              if(F.schema(before)!==job.target.tables.library.schema)throw Error('新增链接列期间发生其他结构变化，请重新对比');
              job.target.tables.library.schema=F.schema(table);op.state='verified';await save(job);return true;
            }
            if(F.schema(table)!==job.target.tables.library.schema)throw Error('飞书表字段结构已变化，请重新对比');
            if(!op.payload){
              const note=Object.entries(table.fieldMap).find(([,f])=>f.name==='游戏备注')?.[0],indexes={};
              for(const [id,v]of Object.entries(table.viewMap||{})){const fs=v.property?.fields||[],at=fs.indexOf(note);indexes[id]=at<0?fs.length:at;}
              op.payload=await W.fieldPayload({base:job.target.base,tableId:job.target.tables.library.id,fieldId:op.fieldId,name:op.name,rev:table.latestCSRev,member:job.member,signature:op.signature,indexes});
              op.state='prepared';await save(job);
            }
            return false;
          }
          if(await inspect())continue;
          try{await (ch||(ch=channel({origin:job.target.origin,url:job.target.source}))).acquire();}catch(e){return pause('tab',e.message);}
          for(;;){
            op.state='sending';await save(job);
            const result=W.classify(await ch.send(op.payload));
            let found=false;
            for(const ms of READBACK){if(ms)await sleep(ms);if(await inspect()){found=true;break;}}
            if(found)break;
            if(result.kind==='pause')return pause(result.reason,result.message);
            if(result.kind==='error')return pause('schema',result.message+'；没有继续写入依赖本列的记录');
            if(op.resends>=RESEND.length){op.state='unknown';await save(job);return pause('schema','新增链接列结果未知，恢复时会按原字段编号核查，不会重复建列');}
            await sleep(RESEND[op.resends++]);await save(job);
          }
        }
      }
      // 修改前确认记录仍在、要改的格子仍是预览时的旧值；已是新值算完成，被他人改过则跳过。
      function setProblem(op,t){
        const record=t.table.recordMap?.[op.recordId];
        if(!record)return {skip:'该记录已被删除，未修改'};
        if(!Y.mismatches(record,op.values,t.table.fieldMap).length)return {already:true};
        const changed=Y.mismatches(record,op.old,t.table.fieldMap).filter(f=>Y.mismatches(record,{[f]:op.values[f]},t.table.fieldMap).length);
        return changed.length?{skip:'「'+changed.join('、')+'」在预览后被他人修改，未覆盖，请重新对比'}:{};
      }
      async function send(op){
        try{await (ch||(ch=channel({origin:job.target.origin,url:job.target.source}))).acquire();}
        catch(e){if(op.payload)op.state='prepared';return pause('tab',e.message);}
        // 每项只读取一次最新快照：写前复核、载荷版本和依赖检查共用这份数据。
        const lib=await fresh(),t=lib[op.table];
        async function skip(message){
          op.state='skipped';op.error=message;await save(job);return {kind:'skip'};
        }
        if(op.kind==='add'){
          if(t.table.recordMap[op.recordId])return {kind:'already'}; // 按原编号核实或报告冲突
          if(Y.occupied(op,t))return skip('预览后目标位置已有记录，未重复新增，请重新对比');
          if(t.ids.length>=Y.LIMIT)return pause('capacity','“'+t.name+'”已达到 '+Y.LIMIT+' 条上限，任务已暂停');
        }else{
          const r=setProblem(op,t);
          if(r.already)return {kind:'already'};
          if(r.skip)return skip(r.skip);
          // 先前的新增可能失败、被跳过或被他人删除。不能停用最后一条链接或清空整行。
          if(op.table==='library'){
            try{Y.simulate({ops:[op]},lib);}
            catch(e){return skip('本次修改将导致链接库不可用，已保留原记录：'+e.message);}
          }
        }
        for(const id of op.dependsOn){
          const dep=job.ops.find(o=>o.id===id),table=lib[dep.table].table,record=table.recordMap[dep.recordId];
          if(!record||Y.mismatches(record,dep.values,table.fieldMap).length)return skip('已核实的目标记录又发生变化，未继续写入，请重新对比');
        }
        if(op.state==='pending'){
          let cells;try{cells=Y.cells(op.values,t.table.fieldMap,{blank:op.kind==='set'});}catch(e){return pause('schema',e.message);}
          // 升级前生成但尚未提交的预览可换用新格式；已提交或结果未知的请求绝不换 ID。
          if(op.kind==='add'&&!W.isNewRecordId(op.recordId))op.recordId=W.recordId();
          op.signature=crypto.randomUUID();
          op.payload=await W.payload({base:job.target.base,tableId:t.id,recordId:op.recordId,cells,rev:t.table.latestCSRev,rank:op.kind==='add'?t.table.rankInfo?.nextRank:undefined,member:job.member,signature:op.signature,set:op.kind==='set'});
          op.state='prepared';await save(job);
        }
        op.state='sending';op.sentAt=now();await save(job);
        const result=W.classify(await ch.send(op.payload));
        // 登录、CSRF、权限等被拒绝时没有写入；恢复时原载荷重发（同 signature 服务端去重），不占用重发次数。
        if(result.kind==='pause'){op.state='prepared';return pause(result.reason,result.message);}
        return result;
      }
      // 读回确认；不存在或未生效时用原 recordId、原 signature、原载荷重发，最多两次，仍不能核实则保留 unknown。
      async function resolve(op,result,delays){
        if(result.kind==='skip')return;
        let v=await verify(op,delays);
        while(v.state==='absent'&&result.kind!=='error'&&op.resends<RESEND.length){
          await sleep(RESEND[op.resends]);op.resends++;
          result=await send(op);if(result==='pause')return 'pause';
          if(result.kind==='skip')return;
          v=await verify(op);
        }
        if(v.state==='match'){op.state='verified';op.error='';op.verifiedAt=now();}
        else if(v.state==='mismatch'){op.state='conflict';op.error='读回内容与预期不一致：'+v.fields.join('、');}
        else if(result.kind==='error'){op.state='failed';op.error=result.message;}
        else{op.state='unknown';op.error='多次读回仍未确认生效，结果未知；没有另建记录，请稍后点“恢复”再次核查';}
        await save(job);
      }
      async function step(op){
        if(op.state==='pending'){
          const deps=op.dependsOn.map(d=>job.ops.find(o=>o.id===d));
          const failed=deps.findIndex(d=>!d||!DONE.includes(d.state));
          if(failed>=0){op.state='blocked';op.error=deps[failed]?.table==='settings'?'所需的游戏配置修改未成功，本行未写入':'目标链接写入未成功，已保留原记录';await save(job);return;}
          job.phase='写入';
        }
        if(['pending','prepared'].includes(op.state)){const r=await send(op);if(r==='pause')return r;job.phase='核实';return resolve(op,r);}
        // 恢复：上次已提交或结果未知，先按 recordId 读回。
        job.phase='核实';
        return resolve(op,{kind:'unknown'},[0,1500]);
      }
      try{
        const config=await getConfig();
        if(config.url!==job.target.configUrl)return await pause('target','数据源配置已改变，任务已暂停；恢复时不会切换写入目标，请改回原数据源或放弃任务');
        if(job.schemaOps?.length||config.revision!==job.target.configRevision){
          // 地址改回后重新解析知识库指向，确认仍是原始多维表格及两张原表，再接受新的配置版本。
          const current=await readTables(config,{requireCompact:true}),latestConfig=await getConfig();
          if(latestConfig.url!==config.url||latestConfig.revision!==config.revision||current.origin!==job.target.origin||current.base!==job.target.base||current.library.id!==job.target.tables.library.id||current.settings.id!==job.target.tables.settings.id||current.settings.schema!==job.target.tables.settings.schema)return await pause('target','飞书目标表或游戏配置结构已变化，任务已暂停，请重新对比');
          job.target.configRevision=config.revision;
        }
        if(await ensureFields()==='pause')return;
        for(const op of job.ops.filter(o=>UNRESOLVED.includes(o.state)))if(await step(op)==='pause')return;
        // 未知写入经恢复核实后，依赖已全部完成的阻塞操作按轮次重新排队并执行：
        // 每轮执行完再检查下一层，直到多层依赖链（配置→记录→停用旧行）全部解锁；
        // 依赖失败/冲突/仍阻塞的保持不动，step() 对依赖未完成的 pending 会重新标为 blocked，不会死循环。
        for(;;){
          const revived=job.ops.filter(o=>o.state==='blocked'&&o.dependsOn.every(d=>DONE.includes(job.ops.find(x=>x.id===d)?.state)));
          if(revived.length){for(const op of revived){op.state='pending';op.error='';}await save(job);}
          let ran=false;
          for(const game of job.plan.games.filter(g=>g.selected)){
            const mine=job.ops.filter(o=>o.game===game.key&&o.state==='pending');if(!mine.length)continue;
            ran=true;
            // 整款游戏首次写入前复核：预览后有人改过本款游戏的行或配置，整款跳过，不覆盖。
            if(!game.checked){
              const lib=await fresh();
              if(Y.stale(game,lib.library,lib.settings)){for(const o of mine){o.state='skipped';o.error='预览后链接库中本游戏已被修改，本次未写入，请重新对比';}await save(job);continue;}
              game.checked=true;
            }
            for(const op of mine)if(await step(op)==='pause')return;
          }
          if(!ran)break;
        }
        job.state='done';job.phase='刷新缓存';job.pause=null;await save(job);
        let cache;try{cache=await refresh();}catch(e){cache={ok:false,error:e.message};}
        job.cache={ok:!!cache?.ok,error:cache?.ok?'':cache?.error||'缓存刷新失败',at:now()};job.phase='完成';await save(job);
      }catch(e){
        try{if(job.state==='running')await pause(e.pause||'error',(e.name==='TimeoutError'?'飞书读取超时':e.message)+'；已写入的内容不受影响，可稍后点“恢复”');}catch{}
      }finally{await ch?.close();}
    }
    async function abandon(id){
      if(activeId===id)throw Error('任务正在执行，不能放弃');
      const job=await store.update(id,job=>{
        if(!job||!(job.state==='ready'||unfinished(job)))throw Error('该任务不能放弃');
        if(job.owner&&job.owner.id!==owner&&now()-job.owner.at<LEASE)throw Error('该任务刚由另一个执行者处理，请稍后再试');
        const cancel=o=>o.state==='sending'?{...o,state:'unknown',error:'放弃时已提交，结果未知，请在飞书核查'}:['pending','prepared'].includes(o.state)?{...o,state:'cancelled'}:o;
        return {...job,state:'cancelled',phase:'已放弃',ops:job.ops.map(cancel),schemaOps:(job.schemaOps||[]).map(cancel)};
      });
      await notify(summary(job));return summary(job);
    }
    async function migration(action){
      if(active||preparing)throw Error('有正在执行的读取或写入，请完成后再生成横排预览');
      preparing=true;
      try{
        let tableId;
        if(action!==undefined){
          let url;
          try{url=new URL(action?.url);F.source(url.href);}catch{throw Error('请填写带 table 参数的横排预览表完整地址');}
          tableId=url.searchParams.get('table');
          if(url.searchParams.getAll('table').length!==1||!/^tbl[A-Za-z0-9]+$/.test(tableId||''))throw Error('请填写带 table 参数的横排预览表完整地址');
        }
        if((await store.list()).some(j=>j.state!=='cancelled'&&(['ready','running','paused'].includes(j.state)||[...j.ops,...(j.schemaOps||[])].some(o=>UNRESOLVED.includes(o.state)))))throw Error('存在待确认、未完成或结果未知的写入任务，请先处理后再迁移');
        const config=await getConfig(),lib=await readTables(config,{requireCompact:true}),H=root.WorkToolFeishuSlots;
        if(lib.library.layout==='slots')throw Error('当前链接库已是横排结构，无需重复迁移');
        const spec=H.migrate(lib.library.rows,lib.settings.rows);
        if(spec.rows.length>Y.LIMIT)throw Error('横排迁移后超过 '+Y.LIMIT+' 条，已停止');
        const audit=H.audit(lib.library.rows,spec.rows,lib.settings.rows);
        const currentConfig=await getConfig();if(currentConfig.url!==config.url||currentConfig.revision!==config.revision)throw Error('数据源在生成预览时已变化，请重新生成');
        const fingerprint=H.fingerprint(lib.library,lib.settings);
        if(action!==undefined){
          if(action.fingerprint!==fingerprint)throw Error('原链接库或游戏配置在生成预览后已变化，请重新生成并导入预览');
          const target=await readTables({url:action.url},{requireCompact:true,libraryTableId:tableId});
          if(target.base!==lib.base||target.origin!==lib.origin||target.library.id!==tableId||target.library.id===lib.library.id||target.library.layout!=='slots')throw Error('请选择同一多维表格中的横排预览表，不要选择正式表');
          if(H.fingerprint(lib.library,target.settings)!==fingerprint)throw Error('核对期间游戏配置已变化，请重新生成预览');
          const signature=rows=>rows.map(row=>JSON.stringify(spec.headers.map(name=>String(row[name]??'').trim()))).sort();
          if(JSON.stringify(signature(target.library.rows))!==JSON.stringify(signature(spec.rows)))throw Error('预览表与生成内容不一致，请检查导入时是否遗漏字段、链接或备注');
          H.audit(lib.library.rows,target.library.rows,lib.settings.rows);
          const latestSource=await readTables(config,{requireCompact:true}),endConfig=await getConfig();
          if(endConfig.url!==config.url||endConfig.revision!==config.revision||latestSource.base!==lib.base||latestSource.origin!==lib.origin||H.fingerprint(latestSource.library,latestSource.settings)!==fingerprint)throw Error('核对期间原链接库或游戏配置已变化，请重新生成预览');
          return {verifiedAt:now(),audit,previewTableId:tableId,sourceTableId:lib.library.id,source:lib.source};
        }
        return {createdAt:now(),source:lib.source,sourceTableId:lib.library.id,fingerprint,audit,...spec,
          backup:{source:lib.source,createdAt:now(),library:lib.library,settings:lib.settings}};
      }finally{preparing=false;}
    }
    return {
      migration,
      prepare:async url=>{if(preparing)throw Error('正在对比，请稍候');preparing=true;try{return await prepareInner(url);}finally{preparing=false;}},abandon,
      run:async(id,skip)=>start(id,['ready'],Array.isArray(skip)?skip:undefined),resume:async id=>start(id,['paused','running']),
      busy:()=>!!active||preparing,
      status:async()=>{const job=await latest();return summary(job,!!job&&activeId===job.id);},
      backup:async id=>{const job=await store.get(id);if(!job)throw Error('没有找到该任务的备份');return {id:job.id,createdAt:job.createdAt,target:job.target,plan:job.plan,
        ops:job.ops.map(({payload,...o})=>o),schemaOps:(job.schemaOps||[]).map(({payload,...o})=>o),snapshot:job.snapshot};},
      idle:()=>active||Promise.resolve()
    };
  }
  const api={create,idbStore,memoryStore,summary};
  root.WorkToolFeishuSyncJob=api;if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(globalThis);
