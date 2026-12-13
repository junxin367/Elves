//! 跨测试子模块共享的 Harness 夹具、桩后端与登录锁辅助函数。

use crate::http_api::*;
use crate::*;
pub(super) use elves_core::{now_ms, sha256_hex};

pub(crate) async fn service_dispatch_fixture() -> (tempfile::TempDir, HarnessAuthorization) {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller;
    let device = {
        let mut auth = controller.auth.lock_state().await;
        let device = Device {
            id: "service-dispatch-device".into(),
            name: "隔离派发测试".into(),
            token_hash: sha256_hex("isolated-service-dispatch-token"),
            client_id_hash: String::new(),
            key_id: auth.access_key.as_ref().unwrap().id.clone(),
            created_at_ms: now_ms(),
            // 功能回归在 Windows 并发构建时可能排队超过两分钟；过期行为由专门用例显式设置。
            expires_at_ms: now_ms() + 3_600_000,
            last_seen_at_ms: now_ms(),
            public_origin: None,
        };
        auth.devices.push(device.clone());
        device
    };
    (directory, controller.authorization(device, Some("send")))
}

pub(crate) async fn harness_fixture() -> (tempfile::TempDir, HarnessAuthorization) {
    harness_fixture_with_store(None).await
}

pub(crate) async fn desktop_authorization(
    mut authorization: HarnessAuthorization,
) -> HarnessAuthorization {
    authorization.device.key_id = desktop::DEVICE_KEY_ID.into();
    authorization.device.expires_at_ms = u64::MAX;
    let controller = &authorization.controller;
    controller
        .auth
        .set_desktop_device_for_test(Some(authorization.device.clone()))
        .await;
    controller.auth.set_desktop_running_for_test(true);
    controller.tunnel.set_running(false);
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: false,
        read_only: true,
        allow_approvals: false,
        ..Default::default()
    });
    controller.auth.lock_state().await.devices.clear();
    authorization.check().await.unwrap();
    authorization
}

/// 进程内只执行一次真实 `git init --quiet` 并把 `.git` 模板目录与文件缓存在内存，
/// 避免 70+ 处夹具每次都拉起 `git.exe` 外部进程，同时不留下任何持久临时目录。
fn install_test_git_repo(target_dir: &std::path::Path) {
    struct GitTemplate {
        dirs: Vec<PathBuf>,
        files: Vec<(PathBuf, Vec<u8>)>,
    }

    fn collect_git_tree(
        root: &std::path::Path,
        current: &std::path::Path,
        dirs: &mut Vec<PathBuf>,
        files: &mut Vec<(PathBuf, Vec<u8>)>,
    ) {
        let rel = current.strip_prefix(root).unwrap().to_path_buf();
        dirs.push(rel);
        for entry in std::fs::read_dir(current).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                collect_git_tree(root, &path, dirs, files);
            } else {
                let file_rel = path.strip_prefix(root).unwrap().to_path_buf();
                files.push((file_rel, std::fs::read(&path).unwrap()));
            }
        }
    }

    static TEMPLATE: std::sync::OnceLock<GitTemplate> = std::sync::OnceLock::new();
    let template = TEMPLATE.get_or_init(|| {
        let seed = tempfile::tempdir().unwrap();
        let mut git = crate::process::hidden_command("git");
        git.args(["init", "--quiet"]).current_dir(seed.path());
        assert!(git.status().unwrap().success());
        let mut dirs = Vec::new();
        let mut files = Vec::new();
        collect_git_tree(
            seed.path(),
            &seed.path().join(".git"),
            &mut dirs,
            &mut files,
        );
        GitTemplate { dirs, files }
    });

    for dir in &template.dirs {
        std::fs::create_dir_all(target_dir.join(dir)).unwrap();
    }
    for (file, bytes) in &template.files {
        std::fs::write(target_dir.join(file), bytes).unwrap();
    }
}

pub(super) async fn harness_authorization_fixture(
    saved: Option<Value>,
) -> (tempfile::TempDir, HarnessAuthorization) {
    let (directory, authorization) = service_dispatch_fixture().await;
    if let Some(saved) = saved {
        crate::storage::test_write(
            directory.path(),
            crate::storage::Domain::Codex,
            serde_json::to_vec(&saved).unwrap(),
        )
        .unwrap();
    }
    install_test_git_repo(directory.path());
    let controller = HarnessController::new(directory.path().to_owned()).unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    controller.tunnel.set_running(true);
    controller
        .auth
        .lock_state()
        .await
        .devices
        .push(authorization.device.clone());
    let authorization = controller.authorization(authorization.device.clone(), Some("send"));
    (directory, authorization)
}

pub(super) async fn harness_fixture_with_store(
    saved: Option<Value>,
) -> (tempfile::TempDir, HarnessAuthorization) {
    let (directory, authorization) = harness_authorization_fixture(saved).await;
    let script = directory.path().join("engine.cjs");
    std::fs::write(&script,r#"
const fs=require('node:fs'),readline=require('node:readline'),crypto=require('node:crypto');
const persisted=fs.existsSync(__dirname+'/persistent-engine.json')?JSON.parse(fs.readFileSync(__dirname+'/persistent-engine.json','utf8')):{};
const threads=new Map(persisted.threads||[]),goals=new Map(persisted.goals||[]),modelContexts=new Map(persisted.contexts||[]),boundaryReads=new Map();let approval=null,related={rows:[],loaded:[]};
const output=v=>{
  if(fs.existsSync(__dirname+'/persistent-fixture'))fs.writeFileSync(__dirname+'/persistent-engine.json',JSON.stringify({
    threads:[...threads].filter(([,t])=>!t.ephemeral),goals:[...goals],contexts:[...modelContexts].filter(([id])=>!threads.get(id)?.ephemeral)}));
  process.stdout.write(JSON.stringify(v)+'\n');
};
const event=(method,params)=>output({method,params});
const logTurn=(t,type,turn)=>{if(t?.path)fs.appendFileSync(t.path,JSON.stringify({
  timestamp:new Date().toISOString(),type:'event_msg',payload:{type,turn_id:turn.id}})+'\n');};
const pageRows=(rows,p,prefix)=>{
  const ordered=p.sortDirection==='asc'?[...rows]:[...rows].reverse();
  const start=p.cursor?Number(String(p.cursor).slice(prefix.length+1)):0,limit=p.limit||100;
  const end=Math.min(start+limit,ordered.length);
  return {data:ordered.slice(start,end),nextCursor:end<ordered.length?`${prefix}:${end}`:null};
};
const permissionSnapshot=(p,base={})=>{
  const mode=p.sandbox||(p.permissions===':read-only'?'read-only':p.permissions===':danger-full-access'?'danger-full-access':null);
  const config=p.config||{};
  const sandbox=p.sandboxPolicy||(mode==='read-only'?{type:'readOnly'}:mode==='danger-full-access'?{type:'dangerFullAccess'}
    :mode==='workspace-write'?{type:'workspaceWrite',writableRoots:config['sandbox_workspace_write.writable_roots']||[p.cwd||__dirname],
      networkAccess:config['sandbox_workspace_write.network_access']||false,
      excludeTmpdirEnvVar:config['sandbox_workspace_write.exclude_tmpdir_env_var']||false,
      excludeSlashTmp:config['sandbox_workspace_write.exclude_slash_tmp']||false}:base.sandbox||{type:'readOnly'});
  return {approvalPolicy:p.approvalPolicy??base.approvalPolicy??'on-request',
    approvalsReviewer:p.approvalsReviewer??base.approvalsReviewer??'user',sandbox,
    activePermissionProfile:p.permissions?{id:p.permissions}:mode||p.sandboxPolicy?null:base.activePermissionProfile??null,
    runtimeWorkspaceRoots:p.runtimeWorkspaceRoots??base.runtimeWorkspaceRoots??[p.cwd||__dirname]};
};
const finish=(id,status='completed')=>{
  const t=threads.get(id),turn=t?.turns.at(-1);if(!turn)return;
  turn.status=status;t.status={type:'idle'};
  logTurn(t,status==='completed'?'task_complete':'turn_aborted',turn);
  event('turn/completed',{threadId:id,turn});
  event('thread/status/changed',{threadId:id,status:t.status});
};
readline.createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);fs.appendFileSync(__dirname+'/requests.jsonl',JSON.stringify(q)+'\n');
 if(!q.method){if(approval){finish(approval.threadId);approval=null;}return;}
 if(q.method==='initialized')return;
  const p=q.params||{},pinPath=__dirname+'/native-pins.json';
  const fastPolicyPath=__dirname+'/fast-policy.json';
  const fastPolicy=fs.existsSync(fastPolicyPath)?JSON.parse(fs.readFileSync(fastPolicyPath,'utf8')):{};
  const sidePolicyPath=__dirname+'/side-policy.json';
  const sidePolicy=fs.existsSync(sidePolicyPath)?JSON.parse(fs.readFileSync(sidePolicyPath,'utf8')):{};
 const nativePins=fs.existsSync(pinPath)?JSON.parse(fs.readFileSync(pinPath,'utf8')):null;
 const pinnedSection='01984de2-8f74-7c91-a3b2-5c5e937cf318';
 const t=threads.get(p.threadId)||nativePins?.rows?.find(row=>row.id===p.threadId)||related.rows.find(row=>row.id===p.threadId);let result={};
 switch(q.method){
 case 'initialize':result={userAgent:sidePolicy.userAgent||'codex_cli_rs/0.169.0-alpha.11.1 (Windows)'};break;
 case 'project/list':result={data:[{id:'project-a',name:'隔离项目',roots:[{path:__dirname}],position:0,metadata:{}}],nextCursor:null};break;
 case 'threadSection/list':
   if(!nativePins){output({id:q.id,error:{code:-32601,message:'unsupported sections'}});return;}
   if(nativePins.sectionError){output({id:q.id,error:{code:nativePins.sectionError,message:'section lookup failed'}});return;}
   result={data:nativePins.missingSection?[]:[{id:pinnedSection,name:'已改名的置顶分区'}],nextCursor:null};break;
 case 'thread/list':
   if(p.attachedToThreadId){
     if(Object.hasOwn(sidePolicy,'attachedResponse')){result=sidePolicy.attachedResponse;break;}
     const rows=[...threads.values(),...related.rows];
     const data=rows.filter(row=>!row.ephemeral&&!!row.archived===!!p.archived
       &&(row.attachedToThreadId===p.attachedToThreadId||sidePolicy.attachedUnrelated));
     const start=Number(p.cursor||0),end=start+(sidePolicy.attachedPageSize||100);
     result={data:data.slice(start,end),nextCursor:sidePolicy.attachedCursorLoop?'1':end<data.length?String(end):null};
   }else if(p.ancestorThreadId){
     if(related.listFailure){output({id:q.id,error:{code:-32000,message:'related lookup failed'}});return;}
     const all=new Map([...threads.values(),...related.rows].map(row=>[row.id,row]));
     const belongs=row=>{const seen=new Set([row.id]);for(let parent=row.parentThreadId;parent&&!seen.has(parent);parent=all.get(parent)?.parentThreadId){if(parent===p.ancestorThreadId)return true;seen.add(parent);}return false;};
     const data=related.rows.filter(row=>!row.ephemeral&&!!row.archived===!!p.archived&&(belongs(row)||related.injectUnrelated));
     const start=Number(p.cursor||0),end=start+(related.pageSize||100);
     result={data:data.slice(start,end),nextCursor:related.cursorLoop?'1':end<data.length?String(end):null};
   }else if(p.sectionId&&nativePins){
     const data=nativePins.ids.map(id=>threads.get(id)||nativePins.rows.find(row=>row.id===id))
       .map(row=>({...row,section:{id:nativePins.wrongSection?'custom':pinnedSection,name:'Pinned'}}));
     const start=Number(p.cursor||0),end=start+(nativePins.pageSize||100);
     result={data:data.slice(start,end),nextCursor:nativePins.cursorLoop?'1':end<data.length?String(end):null};
   }else result={data:[...threads.values(),...(nativePins?.recentIds||[]).map(id=>nativePins.rows.find(row=>row.id===id))]
     .filter(row=>!row.attachedToThreadId),nextCursor:null};
   break;
 case 'thread/loaded/list':result={data:related.loaded,nextCursor:null};break;
 case 'test/seedSubagents':
   related={rows:[],loaded:[],...p};
   for(const row of related.rows)if(related.emitStarted&&row.parentThreadId)event('thread/started',{thread:row});
   for(const e of related.events||[])output(e);
   break;
 case 'thread/section/move':
   if(!nativePins){output({id:q.id,error:{code:-32601,message:'unsupported sections'}});return;}
   if(!t){output({id:q.id,error:{code:-32600,message:'unknown thread'}});return;}
   nativePins.ids=nativePins.ids.filter(id=>id!==p.threadId);
   if(p.sectionId===pinnedSection)nativePins.ids.push(p.threadId);
   nativePins.sections={...nativePins.sections,[p.threadId]:p.sectionId};
   nativePins.moved=true;fs.writeFileSync(pinPath,JSON.stringify(nativePins));
   event('thread/section/changed',{threadId:p.threadId,sectionId:p.sectionId});break;
 case 'thread/start':{
   const id=crypto.randomUUID();const thread={id,cwd:p.cwd,name:fs.existsSync(__dirname+'/naming-fixture')?null:'隔离会话',ephemeral:false,threadSource:'user',source:'appServer',
     projectId:p.projectId,attachedToThreadId:null,status:{type:'idle'},turns:[],createdAt:1,updatedAt:1,path:__dirname+'/'+id+'.jsonl'};
   modelContexts.set(id,{items:[],developerInstructions:p.developerInstructions||'',model:p.model||'gpt-6.1-sol',
     reasoningEffort:p.config?.model_reasoning_effort||'high',permissions:permissionSnapshot(p)});
   threads.set(id,thread);result={thread,model:'gpt-6.1-sol',reasoningEffort:'high',cwd:p.cwd};
   event('thread/started',{thread});break;
 }
 case 'thread/fork':{
   if(!t||t.ephemeral){output({id:q.id,error:{code:-32600,message:'invalid fork parent'}});return;}
   const cutoff=p.lastTurnId?t.turns.findIndex(turn=>turn.id===p.lastTurnId):t.turns.length-1;
   if(p.lastTurnId&&(cutoff<0||t.turns[cutoff].status==='inProgress')){
     output({id:q.id,error:{code:-32600,message:'invalid fork turn'}});return;
   }
   const id=crypto.randomUUID(),ephemeral=p.ephemeral===true;
   const turns=ephemeral||p.attachToSource?[]:structuredClone(t.turns.slice(0,cutoff+1));
   if(!p.lastTurnId&&turns.at(-1)?.status==='inProgress')turns.at(-1).status='interrupted';
   const thread={...t,id,ephemeral,path:ephemeral?null:__dirname+'/'+id+'.jsonl',forkedFromId:p.threadId,
     parentThreadId:null,attachedToThreadId:p.attachToSource?p.threadId:null,turns,status:{type:'idle'}};
   // fork 的界面轮次可以为空，但模型历史必须保留父上下文，避免测试漏掉主任务被继续执行的问题。
   const inherited=modelContexts.get(p.threadId)||{items:[],developerInstructions:''};
   const permissions={...permissionSnapshot(p,inherited.permissions),...sidePolicy.forkPermissions};
   const model=p.model??inherited.model??'gpt-6.1-sol',reasoningEffort=p.config?.model_reasoning_effort??inherited.reasoningEffort??'high';
   modelContexts.set(id,{...inherited,items:[...inherited.items],developerInstructions:p.developerInstructions??inherited.developerInstructions,
     model,reasoningEffort,permissions});
   threads.set(id,thread);result={thread:{...thread,turns:p.excludeTurns?[]:thread.turns},model,reasoningEffort,cwd:t.cwd,...permissions};
   event('thread/started',{thread});break;
 }
 case 'thread/inject_items':{
   if(!t){output({id:q.id,error:{code:-32600,message:'unknown thread'}});return;}
   if(sidePolicy.boundaryDelayMs){
     setTimeout(()=>{modelContexts.get(p.threadId)?.items.push(...p.items);output({id:q.id,result:{}});},sidePolicy.boundaryDelayMs);return;
   }
   if(!sidePolicy.boundaryError||sidePolicy.acceptBoundaryBeforeError)modelContexts.get(p.threadId).items.push(...p.items);
   if(sidePolicy.boundaryError){output({id:q.id,error:{code:sidePolicy.boundaryError,message:'side boundary fixture failure'}});return;}
   break;
 }
 case 'thread/backgroundTerminals/list':{
   const pth=__dirname+'/fixture-terminals.json';
   const tasks=fs.existsSync(pth)?JSON.parse(fs.readFileSync(pth,'utf8')):{};
   result={data:tasks[p.threadId]||[],nextCursor:null};break;
 }
 case 'thread/backgroundTerminals/terminate':{
   const pth=__dirname+'/fixture-terminals.json',tasks=JSON.parse(fs.readFileSync(pth,'utf8'));
   const found=tasks[p.threadId]?.find(x=>x.processId===p.processId);
   if(!found){result={terminated:false};break;}
   tasks[p.threadId]=tasks[p.threadId].filter(x=>x!==found);fs.writeFileSync(pth,JSON.stringify(tasks));
   event('item/completed',{threadId:p.threadId,turnId:'bg-turn',item:{type:'commandExecution',source:'unifiedExecStartup',
     id:found.itemId,processId:found.processId,command:found.command,status:'failed',exitCode:-1,
     aggregatedOutput:'A\r\n',durationMs:100,completedAtMs:1000}});
   result={terminated:true};break;
 }
 case 'thread/unsubscribe':
   if(sidePolicy.idleEventBurst)for(let index=0;index<1024;index++)event('thread/status/changed',{threadId:'idle-background',status:{type:'idle'}});
   if(sidePolicy.idleUnsubscribeError){output({id:q.id,error:{code:-32000,message:'idle unsubscribe outcome unknown'}});return;}
   if(t?.ephemeral&&sidePolicy.unsubscribeError){output({id:q.id,error:{code:sidePolicy.unsubscribeError,message:'side unsubscribe fixture failure'}});return;}
   if(!t){result={status:'notLoaded'};break;}
   if(t.ephemeral){threads.delete(p.threadId);modelContexts.delete(p.threadId);}else t.status={type:'notLoaded'};
   event('thread/closed',{threadId:p.threadId});result={status:'unsubscribed'};break;
 case 'thread/read': if(!t){output({id:q.id,error:{code:-32600,message:'unknown thread'}});return;}
   if(sidePolicy.readFailures?.includes(p.threadId)){output({id:q.id,error:{code:-32000,message:'isolated side read failure'}});return;}
   if(fastPolicy.finishCompactionRead){
     const count=(boundaryReads.get(p.threadId)||0)+1;boundaryReads.set(p.threadId,count);
     if(count===2){const snapshot=structuredClone(t);finish(p.threadId);
       setTimeout(()=>output({id:q.id,result:{thread:snapshot,readState:{firstUnread:null,revision:'r1'}}}),200);return;}
   }
   if(nativePins?.confirmFailure&&nativePins.moved){output({id:q.id,error:{code:-32000,message:'confirmation failed'}});return;}
   if(t.ephemeral&&p.includeTurns&&related.snapshotError){output({id:q.id,error:related.snapshotError});return;}
   const sectionId=nativePins?.ids.includes(p.threadId)?pinnedSection:nativePins?.sections?.[p.threadId];
   const readThread=related.rows.includes(t)?{...t,turns:p.includeTurns?t.turns||[]:[]}:t;
   result={thread:nativePins?{...readThread,section:sectionId?{id:sectionId,name:'Section'}:null}
     :{...readThread,...sidePolicy.readOverrides?.[p.threadId]},
     readState:{firstUnread:null,revision:'r1'}};break;
 case 'thread/resume':
   if(t?.name==='external-writer'){output({id:q.id,error:{code:-32600,message:`thread ${p.threadId} already has an active writer`}});return;}
   result={thread:t,model:'gpt-6.1-sol',reasoningEffort:'high'};break;
 case 'thread/turns/list':
   if(t?.ephemeral&&related.ephemeralHistoryUnavailable){output({id:q.id,error:{code:-32600,message:'ephemeral threads do not support thread/turns/list'}});return;}
    result=pageRows(t?.turns||[],p,'turns');
    if(sidePolicy.sideUserMessagePending&&(t?.ephemeral||t?.attachedToThreadId))
      result.data=result.data.map(turn=>({...turn,items:turn.items.filter(item=>item.type!=='userMessage')}));
    break;
 case 'thread/items/list':{
   result=pageRows(t.turns.find(turn=>turn.id===p.turnId)?.items||[],p,'items');
   result.data=result.data.map(item=>({turnId:t.foreignHistoryTurn?'unrelated-turn':p.turnId,item}));
   if(t.historyCursorLoop&&p.cursor==='items:80')result.nextCursor='items:40';
   break;
 }
 case 'test/seedHistory':
   if(p.finish){finish(p.threadId,p.status||'completed');break;}
   if(p.nativeStatus&&t){t.status=p.nativeStatus;event('thread/status/changed',{threadId:p.threadId,status:t.status});break;}
   for(const frame of p.events||[])output(frame);
   for(const context of p.contexts||[])if(t?.path)fs.appendFileSync(t.path,JSON.stringify({type:'turn_context',payload:context})+'\n');
   if(!p.turns)break;
   t.turns=p.turns;t.historyCursorLoop=p.cursorLoop===true;t.foreignHistoryTurn=p.foreignTurn===true;
   t.status={type:t.turns.some(turn=>turn.status==='inProgress')?'active':'idle'};
   event('thread/status/changed',{threadId:p.threadId,status:t.status});break;
 case 'thread/goal/get':result={goal:goals.get(p.threadId)||null};break;
 case 'thread/goal/set':{
   const goal={...(goals.get(p.threadId)||{createdAt:1,tokensUsed:0,timeUsedSeconds:0,tokenBudget:null}),...p,updatedAt:2};
   goals.set(p.threadId,goal);result={goal};event('thread/goal/updated',{threadId:p.threadId,goal});break;
 }
 case 'thread/goal/clear':goals.delete(p.threadId);event('thread/goal/cleared',{threadId:p.threadId});break;
 case 'turn/start':{
   const context=modelContexts.get(p.threadId);
   if(context){
     context.model=p.model??context.model;context.reasoningEffort=p.effort??context.reasoningEffort;
     context.permissions=permissionSnapshot(p,context.permissions);
     context.items.push({type:'message',role:'user',content:p.input.map(item=>item.type==='text'?{type:'input_text',text:item.text}:item)});
     fs.appendFileSync(__dirname+'/model-inputs.jsonl',JSON.stringify({threadId:p.threadId,...context})+'\n');
   }
   const turn={id:crypto.randomUUID(),status:'inProgress',items:[{id:crypto.randomUUID(),type:'userMessage',content:p.input,clientUserMessageId:p.clientUserMessageId}]};
   if(t.path)fs.appendFileSync(t.path,JSON.stringify({type:'turn_context',payload:{turn_id:turn.id,
     collaboration_mode:p.collaborationMode||{mode:'default',settings:{developer_instructions:null}}}})+'\n');
   t.turns.push(turn);t.status={type:'active'};logTurn(t,'task_started',turn);
    // 侧边回执可能先到、正文条目仍未同步；回归测试不能总在 turn/started 中提前提供完整用户输入。
    const started=(t.ephemeral||t.attachedToThreadId)&&sidePolicy.sideUserMessagePending?{...turn,items:[]}:turn;
    event('turn/started',{threadId:p.threadId,turn:started});result={turn:started};
   const prompt=p.input.find(i=>i.type==='text')?.text||'';
   if(prompt.includes('uncertain')){
     setTimeout(()=>finish(p.threadId),20);
     output({id:q.id,error:{code:-32603,message:'test failure after acceptance'}});return;
   }
   if(prompt.includes('approval')){
     approval={threadId:p.threadId};output({id:q.id,method:'item/commandExecution/requestApproval',
       params:{threadId:p.threadId,turnId:turn.id,itemId:'command-a',command:'echo test',availableDecisions:['accept','decline']}});
   }else if(!prompt.includes('wait'))setTimeout(()=>finish(p.threadId),prompt.includes('linger')?500:20);
   break;
 }
 case 'turn/steer':result={turnId:t.turns.at(-1).id};break;
 case 'turn/interrupt':finish(p.threadId,'interrupted');break;
 case 'thread/compact/start':{
   if(fastPolicy.compactReject){output({id:q.id,error:{code:-32600,message:'compaction rejected before execution'}});return;}
   if(fastPolicy.nativeCompactionTurns){
     const compact=()=>{
       const turn={id:crypto.randomUUID(),status:'inProgress',items:[]},item={id:crypto.randomUUID(),type:'contextCompaction'};
       t.turns.push(turn);t.status={type:'active'};logTurn(t,'task_started',turn);
       event('turn/started',{threadId:p.threadId,turn});
       event('item/started',{threadId:p.threadId,turnId:turn.id,item});
       setTimeout(()=>{
         if(turn.status!=='inProgress')return;
         const status=fastPolicy.compactOutcome||'completed';
         if(status==='completed')event('item/completed',{threadId:p.threadId,turnId:turn.id,item});
         finish(p.threadId,status);
       },fastPolicy.compactDelayMs||20);
     };
     if(fastPolicy.compactReplyFirst){output({id:q.id,result:{}});setImmediate(compact);return;}
     compact();break;
   }
   event('item/started',{threadId:p.threadId,turnId:'compact',item:{id:'compact',type:'contextCompaction'}});
   setTimeout(()=>event('item/completed',{threadId:p.threadId,turnId:'compact',item:{id:'compact',type:'contextCompaction'}}),fastPolicy.compactDelayMs||20);break;
 }
 case 'thread/name/set':
   if(t.forkedFromId&&t.name==='reject-fork-name'){output({id:q.id,error:{code:-32000,message:'name fixture failure'}});return;}
   t.name=p.name;break;
 case 'thread/revert':{
   const index=t.turns.findIndex(turn=>turn.id===p.beforeTurnId);
   if(index<0||t.turns.some(turn=>turn.status==='inProgress')){
     output({id:q.id,error:{code:-32600,message:'invalid history revert'}});return;
   }
   t.turns=t.turns.slice(0,index);result={thread:t};
   event('thread/reverted',{threadId:p.threadId});break;
 }
  case 'thread/delete':
    if(t?.name==='reject-delete'){output({id:q.id,error:{code:-32001,message:'fixture deletion rejected'}});return;}
    if(t?.name==='busy-delete'){output({id:q.id,error:{code:-32600,message:`thread ${p.threadId} already has an active writer`}});return;}
    if(fs.existsSync(__dirname+'/delete-policy.json')){
      const policy=JSON.parse(fs.readFileSync(__dirname+'/delete-policy.json','utf8'));
      const complete=()=>{
        if(policy.blockStore){
          fs.writeFileSync(__dirname+'/test-storage-codex.blocked','blocked');
        }
        if(policy.error){output({id:q.id,error:policy.error});return;}
        if(policy.disconnect){process.exit(0);return;}
        if(policy.malformed){output({id:q.id,result:null});return;}
        threads.delete(p.threadId);related.rows=related.rows.filter(row=>row.id!==p.threadId);
        if(policy.notification)event('thread/deleted',{threadId:p.threadId});
        output({id:q.id,result:{}});
      };
      setTimeout(complete,policy.delayMs||0);return;
    }
    threads.delete(p.threadId);related.rows=related.rows.filter(row=>row.id!==p.threadId);break;
 case 'thread/readState/update':result={readState:{firstUnread:null,revision:'r2'}};break;
 case 'skills/list':result={data:p.cwds.map(cwd=>({cwd,skills:[],errors:[]}))};break;
 case 'model/list':result={data:[{id:'gpt-6.1-sol',model:'gpt-6.1-sol',serviceTiers:fastPolicy.noTiers?[]:[{id:'priority',name:'Fast'}],
   ...(fastPolicy.modelFlagsDisabled?{supports_fast:false,fastModeSupported:false}:{}),
   supportedReasoningEfforts:[{reasoningEffort:'high'}]}],nextCursor:null};break;
 case 'account/read':result={account:{type:fastPolicy.accountType||'apiKey'}};break;
 case 'configRequirements/read':result=fastPolicy.requirementsMalformed?{requirements:'unknown'}:fastPolicy.requirementsUnknown?{}:
   {requirements:fastPolicy.requirementsDenied?{featureRequirements:{fast_mode:false}}:null};break;
 case 'config/read':result={config:{model:'gpt-6.1-sol',model_reasoning_effort:'high',model_provider:fastPolicy.provider||'test',
   developer_instructions:sidePolicy.developerInstructions??null,
   approval_policy:fastPolicy.approvalPolicy||'on-request',sandbox_mode:fastPolicy.sandboxMode||'workspace-write',
   sandbox_workspace_write:{writable_roots:[],network_access:false},
   features:{fast_mode:fastPolicy.configFast!==false},service_tier:fastPolicy.defaultTier||null}};break;
 default: output({id:q.id,error:{code:-32601,message:'unsupported: '+q.method}});return;
 }
 if(q.method==='thread/read'&&sidePolicy.idleReadDelayMs&&p.threadId===sidePolicy.idleReadId){
   setTimeout(()=>output({id:q.id,result}),sidePolicy.idleReadDelayMs);return;
 }
 output({id:q.id,result});
});
"#).unwrap();
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .arg(&script)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut process =
        crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap();
    process.codex_home = Some(directory.path().join("codex-home"));
    authorization
        .controller
        .engines
        .codex()
        .install_test_process(process)
        .await;
    (directory, authorization)
}

pub(super) fn harness_engine_requests(directory: &FsPath) -> Vec<Value> {
    std::fs::read_to_string(directory.join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect()
}

pub(super) async fn harness_active_side_fixture()
-> (tempfile::TempDir, HarnessAuthorization, String) {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent"}),
            &authorization,
        )
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":main["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap().to_owned();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait first","clientUserMessageId":"side-first"}),
            &authorization,
        )
        .await
        .unwrap();
    (directory, authorization, id)
}

pub(super) async fn harness_wait_side_starts(
    directory: &std::path::Path,
    id: &str,
    expected: usize,
) {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if harness_engine_requests(directory)
                .iter()
                .filter(|frame| {
                    frame["method"] == "turn/start" && frame["params"]["threadId"] == id
                })
                .count()
                >= expected
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("侧边队列没有按正常完成事件继续派发");
}

pub(super) struct OfflineTestBackend;

#[async_trait::async_trait]
impl TestRemoteBackend for OfflineTestBackend {
    async fn call(&self, _action: &str, _payload: Value) -> anyhow::Result<Value> {
        anyhow::bail!("native bridge unavailable during test")
    }
}

pub(crate) const LOGIN_TEST_KEY: &str = "isolated-login-key";

/// 跨测试进程复用同一份预生成的 `remote-access-key.json` 密钥材料，
/// 避免各夹具重复执行 60 万次 PBKDF2 派生并反复击穿验证缓存。
pub(crate) fn install_test_access_key(state_dir: &std::path::Path) {
    static KEY_BYTES: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    let bytes = KEY_BYTES.get_or_init(|| {
        let seed_dir = tempfile::tempdir().unwrap();
        configure_access_key(seed_dir.path(), LOGIN_TEST_KEY).unwrap();
        std::fs::read(seed_dir.path().join("remote-access-key.json")).unwrap()
    });
    std::fs::write(state_dir.join("remote-access-key.json"), bytes).unwrap();
}

pub(super) fn login_lock_test_state() -> (tempfile::TempDir, WebState) {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let directory = tempfile::Builder::new()
        .prefix("remote-login-lock-")
        .tempdir_in(temp_root)
        .unwrap();
    install_test_access_key(directory.path());
    let state = reopened_login_lock_state(directory.path());
    (directory, state)
}

pub(super) fn reopened_login_lock_state(directory: &std::path::Path) -> WebState {
    let controller =
        HarnessController::with_test_backend(Arc::new(OfflineTestBackend), directory.to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.tunnel.set_running(true);
    WebState {
        desktop: false,
        controller,
        settings: RemoteAccessSettings::default(),
    }
}

pub(super) async fn login_lock_attempt(
    state: &WebState,
    candidate: &str,
    peer: &str,
) -> Result<Response, ApiError> {
    connect(
        State(state.clone()),
        ConnectInfo(peer.parse().unwrap()),
        Extension(RequestTrustContext::default()),
        HeaderMap::new(),
        Json(json!({"key":candidate})),
    )
    .await
}

pub(super) fn login_cookie(response: &Response) -> String {
    response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}
