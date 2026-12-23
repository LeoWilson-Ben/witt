"use strict";
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');const {EventEmitter}=require('node:events');const readline=require('node:readline');
const EFFORTS=['low','medium','high','xhigh','max'];
const isAntigravityProvider=(p)=>p==='antigravity'||p==='antigravity2';
const labels={low:'快速',medium:'均衡',high:'深入',xhigh:'极致',max:'巅峰'};
const efforts=ids=>ids.map(id=>({id,label:labels[id],description:labels[id]}));
// Classify private CLI diagnostics without returning their raw content.
function cliFailureMessage(value){
 const text=typeof value==='string'?value:'';
 if(/not (?:currently )?available in your (?:location|region|country)|not eligible.*(?:location|region|country)|unsupported (?:location|region|country)/i.test(text))return 'Antigravity 拒绝当前账号的地区资格：所在地区暂不受支持。登录成功不代表具备模型使用资格，请检查官方账号可用地区。';
 if(/eligibility check failed|not eligible/i.test(text))return '当前账号未通过 Antigravity 使用资格检查，请在官方页面确认账号资格。';
 if(/unauthenticated|authentication required|not (?:signed|logged) in|invalid_grant|expired.*token/i.test(text))return '该账号的授权已失效，请在账号管理中重新登录。';
 if(/quota|resource_exhausted|rate.?limit|too many requests/i.test(text))return '该账号额度已用尽或请求受限，请稍后重试或检查官方额度。';
 if(/model.*(?:not found|not available|unsupported)|unknown model/i.test(text))return '当前账号无法使用此模型，请刷新模型列表后重新选择。';
 return '';
}

class ProviderRuntime{
 constructor(options){this.owner=options.owner;this.services=options.services;this.spawn=options.spawn||spawn;this.clients=new Map();}
 service(provider){const service=this.services[provider];if(!service)throw Error('账号类型不可用');return service;}
 env(provider){return this.service(provider).env(this.owner);}
 home(provider){const env=this.env(provider);return provider==='claude'?env.CLAUDE_CONFIG_DIR:env.HOME;}
 provider(profile){return profile?.provider||null;}
 models(provider){
  if(provider==='claude')return ['sonnet','opus','haiku'].map((name,i)=>({id:'claude:'+name,model:'claude:'+name,displayName:'Claude '+name[0].toUpperCase()+name.slice(1),description:i===0?'日常编程与分析':i===1?'复杂推理与长任务':'快速处理轻量任务',isDefault:i===0,reasoningEfforts:efforts(name==='haiku'?['low','medium','high']:EFFORTS),defaultReasoningEffort:'medium'}));
  let rows=this.service(provider).modelCache.get(this.owner)?.models;
  if(!rows)try{rows=JSON.parse(fs.readFileSync(path.join(this.home(provider),'witt-models.json'),'utf8'));}catch{rows=[];}
  const groups=new Map();for(const row of rows||[]){if(!/^(?:gemini|claude|gpt)-[a-zA-Z0-9._-]+$/.test(row.slug||''))continue;const m=row.slug.match(/^(.*)-(low|medium|high|xhigh|max)$/),base=m?m[1]:row.slug,level=m?m[2]:'medium';const g=groups.get(base)||{id:'gemini:'+base,model:'gemini:'+base,displayName:String(row.name||base).replace(/\s*\((Low|Medium|High|Max)\)\s*$/i,''),description:'通过 Antigravity CLI',variants:{}};g.variants[level]=row.slug;groups.set(base,g);}
  const result=[...groups.values()].map(g=>({...g,displayName:g.displayName.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i,''),reasoningEfforts:efforts(EFFORTS.filter(e=>g.variants[e])),defaultReasoningEffort:g.variants.medium?'medium':Object.keys(g.variants)[0]}));
  if(result.length){const primary=result.find(m=>/3\.8.*flash/i.test(m.id))||result[0];primary.isDefault=true;}return result;
 }
 defaultModel(provider){return this.models(provider).find(m=>m.isDefault)?.id||this.models(provider)[0]?.id||'';}
 allowed(model,profile){return this.models(profile.provider).some(m=>m.id===model);}
 reasoning(model,profile,requested){const item=this.models(profile.provider).find(m=>m.id===model);return item?.reasoningEfforts.some(e=>e.id===requested)?requested:item?.defaultReasoningEffort||'medium';}
 async capabilities(profile){try{if(isAntigravityProvider(profile.provider)&&(await this.service(profile.provider).account(this.owner)).authenticated)await this.service(profile.provider).availableModels(this.owner);
  }catch{/* Retain the last discovered models when account refresh is unavailable. */}
  return {codexProfile:profile.id,provider:profile.provider,models:this.models(profile.provider),skills:[],mcpServers:[],features:[],collaborationModes:[],support:{fork:false,compact:false,review:false,plans:true},checkedAt:new Date().toISOString()};}
 async usage(profile){return {provider:profile.provider,codexProfile:profile.id,rateLimits:null,quota:isAntigravityProvider(profile.provider)?await this.service(profile.provider).quota(this.owner):{available:false,groups:[],message:'此账号暂未提供可读取的额度数据'}};}
 client(profile){let client=this.clients.get(profile.id);if(!client){client=new CliAgentClient(this,profile);this.clients.set(profile.id,client);}return client;}
}
class CliAgentClient extends EventEmitter{
 constructor(runtime,profile){super();this.runtime=runtime;this.profile=profile;this.provider=profile.provider;this.closed=false;this.sessions=new Map();this.runs=new Map();this.pendingRequests=new Map();this.warmProcs=new Map();this.warmIdleMs=1_800_000;this.setMaxListeners(0);}
 async start(){}
 sessionDir(){const dir=path.join(this.runtime.home(this.provider),'witt-sessions');fs.mkdirSync(dir,{recursive:true,mode:0o700});return dir;}
 loadSession(id){if(!/^[a-f0-9-]{36}$/.test(id||''))throw Error('会话编号无效');let s=this.sessions.get(id);if(!s){try{s=JSON.parse(fs.readFileSync(path.join(this.sessionDir(),id+'.json'),'utf8'));}catch{throw Error('这个账号的会话上下文不可用，请新建对话');}this.sessions.set(id,s);}return s;}
 saveSession(s){fs.writeFileSync(path.join(this.sessionDir(),s.id+'.json'),JSON.stringify(s),{mode:0o600});}
 contextWindowFor(modelId){
  const name=String(modelId||'').toLowerCase();
  if(name.includes('gemini'))return 1000000;
  if(name.includes('claude'))return 200000;
  if(name.includes('gpt'))return 128000;
  return 200000;
 }
 async request(method,args={}){
  if(method==='thread/start'){const id=crypto.randomUUID(),s={id,cwd:args.cwd,instructions:args.developerInstructions||'',nativeSession:null,sandbox:args.sandbox,mcpConfigPath:args.mcpConfigPath||null};this.sessions.set(id,s);this.saveSession(s);return {thread:{id}};}
  if(method==='thread/resume'){const s=this.loadSession(args.threadId);s.cwd=args.cwd||s.cwd;s.instructions=args.developerInstructions||s.instructions;s.sandbox=args.sandbox||s.sandbox;if(args.mcpConfigPath!==undefined)s.mcpConfigPath=args.mcpConfigPath;return {thread:{id:s.id}};}
  if(method==='turn/start'){
   if(!(await this.runtime.service(this.provider).account(this.runtime.owner)).authenticated)throw Error('请先登录对应账号');
   if(!this.runtime.allowed(args.model,this.profile))throw Error('该账号的模型不可用，请刷新模型列表');
   const id=crypto.randomUUID(),s=this.loadSession(args.threadId),run={id,threadId:s.id,session:s,args,stopped:false,settled:false,pending:[],part:0,expectedResults:0,completedResults:0,stdinOpen:false,stepTexts:new Map(),reasoningTexts:new Map(),askedSteps:new Set(),awaitingAskQuestion:false,lastMessageItemId:null,lastMessageText:''};this.runs.set(id,run);
   setImmediate(()=>this.launch(run,args.input));return {turn:{id}};
  }
  if(method==='turn/interrupt'){const run=this.runs.get(args.turnId)||[...this.runs.values()].find(r=>r.threadId===args.threadId);if(run){run.stopped=true;run.stdinOpen=false;this.retireWarm(run.threadId,true);this.kill(run);this.finish(run,'interrupted','');}return {};}
  if(method==='turn/steer'){
   const run=[...this.runs.values()].find(r=>r.threadId===args.threadId&&!r.settled&&!r.stopped);
   if(!run)throw Error('no active turn');
   if(isAntigravityProvider(this.provider)){
    if(!run.stdinOpen||!run.child?.stdin?.writable)throw Error('no active turn');
    const content=this.inputText(args.input);
    if(!content)return {};
    if(run.awaitingAskQuestion){
     run.awaitingAskQuestion=false;
     for(const [reqId,entry] of [...this.pendingRequests.entries()]){
      if(entry?.run===run)this.pendingRequests.delete(reqId);
     }
     run.expectedResults=Math.max(run.expectedResults,run.completedResults)+1;
    }else{
     run.expectedResults+=1;
    }
    run.child.stdin.write(JSON.stringify({event:'user',message:{content}})+'\n');
    return {};
   }
   run.pending.push(args.input);return {};
  }
  if(method==='skills/list'||method==='mcpServerStatus/list'||method==='experimentalFeature/list')return {data:[]};
  if(method==='model/list')return {data:this.runtime.models(this.provider)};
  if(method==='collaborationMode/list')return {data:[]};
  throw Error('这个账号暂不支持此操作');
 }
 notify(run,method,data){this.emit('notification',method,{threadId:run.threadId,turnId:run.id,...data});}
 inputText(input){return (input||[]).map(item=>item.type==='text'?item.text:item.type==='localImage'?`附件图片：${item.path}`:'').filter(Boolean).join('\n');}
 retireWarm(threadId,forceKill=false){
  const proc=this.warmProcs.get(threadId);
  if(!proc)return;
  this.warmProcs.delete(threadId);
  if(proc.idleTimer){clearTimeout(proc.idleTimer);proc.idleTimer=null;}
  proc.activeRun=null;
  try{proc.child?.stdin?.end();}catch{}
  if(forceKill&&proc.child){
   try{process.kill(-proc.child.pid,'SIGTERM');}catch{try{proc.child.kill();}catch{}}
  }
 }
 parkWarm(run){
  const proc=run.warm;
  if(!proc||this.warmIdleMs<=0||this.closed||proc.child.killed||proc.child.exitCode!=null||!proc.child.stdin?.writable){
   this.retireWarm(run.threadId,false);
   try{run.child?.stdin?.end();}catch{}
   return;
  }
  proc.activeRun=null;
  proc.lastUsedAt=Date.now();
  if(proc.idleTimer)clearTimeout(proc.idleTimer);
  proc.idleTimer=setTimeout(()=>this.retireWarm(run.threadId,false),this.warmIdleMs);
  proc.idleTimer.unref?.();
  // Cap idle warm processes to 2 so memory stays tiny
  const idle=[...this.warmProcs.entries()].filter(([,p])=>!p.activeRun).sort((a,b)=>a[1].lastUsedAt-b[1].lastUsedAt);
  while(idle.length>2){const [oldId]=idle.shift();this.retireWarm(oldId,false);}
 }
 launch(run,input){
  if(run.stopped||run.settled)return;
  const service=this.runtime.service(this.provider),model=this.runtime.models(this.provider).find(m=>m.id===run.args.model),effort=this.runtime.reasoning(run.args.model,this.profile,run.args.effort),env=this.runtime.env(this.provider),s=run.session;
  const prompt=this.inputText(input),args=[];
  const sandboxMode=run.args.sandbox||s.sandbox||'';
  let warmSignature='';
  if(this.provider==='claude'){
   args.push('-p','--output-format','stream-json','--verbose','--include-partial-messages','--model',model.id.slice('claude:'.length),'--effort',effort);
   if(s.nativeSession)args.push('--resume',s.nativeSession);else args.push('--session-id',s.id);
   if(s.mcpConfigPath)args.push('--mcp-config',s.mcpConfigPath);
   if(s.instructions)args.push('--append-system-prompt',s.instructions);
   if(sandboxMode==='read-only')args.push('--permission-mode','plan');else if(sandboxMode==='danger-full-access')args.push('--dangerously-skip-permissions');else args.push('--permission-mode','acceptEdits');
  }else{
   const variantSlug=model.variants[effort]||Object.values(model.variants||{})[0]||model.id.replace(/^gemini:/,'');
   const instrHash=crypto.createHash('sha1').update(String(s.instructions||'')).digest('hex').slice(0,12);
   warmSignature=`${variantSlug}|${effort}|${sandboxMode}|${s.cwd}|${s.mcpConfigPath||''}|${instrHash}`;
   const existingWarm=this.warmProcs.get(run.threadId);
   if(existingWarm&&!existingWarm.activeRun&&existingWarm.signature===warmSignature&&!existingWarm.child.killed&&existingWarm.child.exitCode==null&&existingWarm.child.stdin?.writable){
    if(existingWarm.idleTimer){clearTimeout(existingWarm.idleTimer);existingWarm.idleTimer=null;}
    existingWarm.activeRun=run;
    existingWarm.lastUsedAt=Date.now();
    run.warm=existingWarm;run.child=existingWarm.child;run.part++;run.itemId=`${run.id}-message-${run.part}`;run.text='';run.result=null;run.failed=false;run.failureMessage='';run.diagnostics='';
    run.expectedResults=1;run.completedResults=0;run.stdinOpen=true;
    if(run.part===1)this.notify(run,'turn/started',{turn:{id:run.id}});
    existingWarm.child.stdin.write(JSON.stringify({event:'user',message:{content:prompt}})+'\n');
    return;
   }
   if(existingWarm)this.retireWarm(run.threadId,false);
   args.push('--input-format','stream-json','--output-format','stream-json','--model',variantSlug,'--log-file','/dev/null');
   if(/-(?:low|medium|high|xhigh|max)$/.test(variantSlug))args.push('--effort',effort);
   if(s.nativeSession)args.push('--conversation',s.nativeSession);
   if(sandboxMode==='read-only')args.push('--mode','plan');else if(sandboxMode==='danger-full-access')args.push('--dangerously-skip-permissions');else args.push('--mode','accept-edits','--sandbox');
  }
  const text=isAntigravityProvider(this.provider)&&!s.nativeSession&&s.instructions?s.instructions+'\n\n'+prompt:prompt;
  const child=this.runtime.spawn(service.bin,args,{cwd:s.cwd,env,detached:true,stdio:['pipe','pipe','pipe']});run.child=child;run.part++;run.itemId=`${run.id}-message-${run.part}`;run.text='';run.result=null;run.failed=false;run.failureMessage='';run.diagnostics='';
  if(run.part===1)this.notify(run,'turn/started',{turn:{id:run.id}});
  const lines=readline.createInterface({input:child.stdout,crlfDelay:Infinity});
  const proc=isAntigravityProvider(this.provider)?{child,lines,signature:warmSignature,activeRun:run,idleTimer:null,lastUsedAt:Date.now()}:null;
  if(proc){run.warm=proc;this.warmProcs.set(run.threadId,proc);}
  lines.on('line',line=>{
   const cur=proc?proc.activeRun:run;
   if(!cur||cur.stopped||cur.settled||line.length>4*1024*1024)return;
   try{this.event(cur,JSON.parse(line));}catch{}
  });
  child.stderr.on('data',chunk=>{
   const cur=proc?proc.activeRun:run;
   if(!cur||cur.settled)return;
   cur.diagnostics=(cur.diagnostics+chunk.toString()).slice(-8192);
   cur.failureMessage=cur.failureMessage||cliFailureMessage(cur.diagnostics);
  });
  child.stdin.on('error',()=>{const cur=proc?proc.activeRun:run;if(cur)cur.stdinOpen=false;});
  child.on('error',()=>{
   const cur=proc?proc.activeRun:run;
   if(proc&&this.warmProcs.get(run.threadId)===proc)this.warmProcs.delete(run.threadId);
   if(!cur)return;
   cur.stdinOpen=false;
   if(!cur.stopped)this.finish(cur,'failed','无法启动对应 CLI，请检查安装与登录状态');
  });
  child.on('close',code=>{
   const cur=proc?proc.activeRun:run;
   if(proc){
    if(proc.idleTimer){clearTimeout(proc.idleTimer);proc.idleTimer=null;}
    if(this.warmProcs.get(run.threadId)===proc)this.warmProcs.delete(run.threadId);
    proc.activeRun=null;
   }
   if(!cur)return;
   cur.stdinOpen=false;
   if(cur.stopped||cur.settled)return;
   if(cur.pending.length&&code===0&&!cur.failed){const next=cur.pending.splice(0).flat();setImmediate(()=>this.launch(cur,next));return;}
   if(cur.awaitingAskQuestion){
    this.finish(cur,'failed',cur.failureMessage||'等待你的确认时会话已中断，请重试');
    return;
   }
   const rawFinal=cur.result||cur.lastMessageText||cur.text;
   const finalText=String(rawFinal||'').replace(/\[\[ask:[\s\S]*?(?:\]\]|$)/g,'').trim();
   if(code===0&&!cur.failed&&finalText)this.finish(cur,'completed',finalText,cur.lastMessageItemId||cur.itemId);
   else this.finish(cur,'failed',cur.failureMessage||'执行未完成，请检查该账号的登录状态、模型访问权限或额度');
  });
  if(isAntigravityProvider(this.provider)){
   run.expectedResults=1;run.completedResults=0;run.stdinOpen=true;
   child.stdin.write(JSON.stringify({event:'user',message:{content:text}})+'\n');
  }else child.stdin.end(text);
 }
 emitUsage(run,usage){
  if(!usage||typeof usage!=='object')return;
  const inputTokens=Math.max(0,Number(usage.input_tokens||0)+Number(usage.cache_read_tokens||0));
  const totalTokens=Math.max(0,Number(usage.total_tokens||0));
  if(!inputTokens&&!totalTokens)return;
  this.notify(run,'thread/tokenUsage/updated',{
   tokenUsage:{
    modelContextWindow:this.contextWindowFor(run.args.model),
    last:{inputTokens},
    total:{totalTokens},
   },
  });
 }
 normalizeAskQuestions(rawQuestions){
  let list=rawQuestions;
  if(typeof list==='string'){try{list=JSON.parse(list);}catch{list=[];}}
  if(!Array.isArray(list))return [];
  return list.slice(0,6).map((q,idx)=>({
   id:String(q?.id||`q-${idx+1}`),
   header:String(q?.header||'').trim(),
   question:String(q?.question||'请选择如何继续'),
   isOther:q?.isOther!==false&&q?.allowOther!==false,
   isMultiSelect:Boolean(q?.isMultiSelect||q?.is_multi_select),
   options:(Array.isArray(q?.options)?q.options:[]).slice(0,12).map(opt=>typeof opt==='string'?{label:opt,description:''}:{label:String(opt?.label||''),description:String(opt?.description||'')}).filter(o=>o.label),
  }));
 }
 extractAskDirective(text){
  const source=String(text||'');
  const match=source.match(/\[\[ask:([\s\S]*?)\]\]/);
  if(!match)return null;
  let parsed=null;
  try{parsed=JSON.parse(match[1].trim());}catch{return null;}
  const rawQuestions=Array.isArray(parsed)?parsed:(Array.isArray(parsed?.questions)?parsed.questions:[]);
  const questions=this.normalizeAskQuestions(rawQuestions);
  if(!questions.length)return null;
  const cleanText=source.replace(match[0],'').trim();
  return {questions,cleanText};
 }
 extractImagePaths(text){
  const matches=String(text||'').match(/\/[^\s"'<>()`]+\.(?:png|jpg|jpeg|webp|gif)/ig)||[];
  return [...new Set(matches)];
 }
 mapAntigravityTool(run,step){
  const done=step.state==='DONE';
  const method=done?'item/completed':'item/started';
  const itemId=`${run.id}-tool-${step.step_index}`;
  const info=step.tool_info||{};
  const name=String(step.tool_name||info.name||'工具执行');
  const params=info.parameters&&typeof info.parameters==='object'?info.parameters:{};
  const output=typeof info.output==='string'?info.output:(info.output!=null?JSON.stringify(info.output):'');
  const errText=info.error?(typeof info.error==='string'?info.error:String(info.error.message||info.error.type||'执行失败')):'';
  const durationMs=typeof step.duration_seconds==='number'&&Number.isFinite(step.duration_seconds)?Math.round(step.duration_seconds*1000):null;

  if(name==='ask_question'){
   const questions=this.normalizeAskQuestions(params.questions);
   if(questions.length&&!run.askedSteps.has(step.step_index)&&!(done&&output.trim())){
    run.askedSteps.add(step.step_index);
    run.awaitingAskQuestion=true;
    const reqId=`agy-ask-${run.id}-${step.step_index}`;
    this.pendingRequests.set(reqId,{run,questions});
    this.emit('request',{id:reqId,method:'item/tool/requestUserInput',params:{threadId:run.threadId,turnId:run.id,questions}});
   }
   return;
  }
  if(name==='update_steps'){
   let rawSteps=params.steps;
   if(typeof rawSteps==='string'){try{rawSteps=JSON.parse(rawSteps);}catch{rawSteps=[];}}
   if(!Array.isArray(rawSteps))rawSteps=[];
   const statusMap={done:'completed',completed:'completed',in_progress:'in_progress',pending:'pending',failed:'failed',skipped:'completed'};
   const plan=rawSteps.map(s=>({step:String(s?.title||s?.step||''),status:statusMap[String(s?.status||'pending').toLowerCase()]||'pending'})).filter(s=>s.step);
   this.notify(run,'turn/plan/updated',{plan,explanation:String(params.explanation||'')});
   return;
  }
  if(name==='run_command'||name==='send_command_input'||name==='command_status'||name==='manage_task'){
   const cmd=String(params.CommandLine||params.command||params.cmd||params.Input||(name==='manage_task'?`${params.Action||'status'} ${params.TaskId||''}`.trim():name));
   let exitCode=null;
   if(done){
    if(errText)exitCode=1;
    else{
     const m=output.match(/Command exited with code (\d+)/i)||output.match(/\bexit(?:ed with)? code[:\s]+(\d+)/i);
     exitCode=m?Number(m[1]):0;
    }
   }
   const aggregatedOutput=errText?(output?`${output}\n${errText}`:errText):output;
   this.notify(run,method,{item:{id:itemId,type:'commandExecution',command:cmd,cwd:String(params.Cwd||params.cwd||params.workdir||run.session.cwd||''),aggregatedOutput,exitCode,durationMs}});
   return;
  }
  if(['write_to_file','write_file','replace_file_content','multi_replace_file_content','edit_file','sed_file','notebook_edit','delete_file'].includes(name)){
   const filePath=String(params.TargetFile||params.Path||params.FilePath||params.file_path||'');
   const kindType=name==='delete_file'?'delete':(name==='write_to_file'||name==='write_file')?'add':'update';
   let diffText=output||params.ReplacementContent||params.Replacement||'';
   if(!diffText&&Array.isArray(params.Edits)){
    diffText=params.Edits.map((e,i)=>`# Edit ${i+1}\n${String(e?.Replacement||'')}`).join('\n\n');
   }else if(!diffText&&Array.isArray(params.ReplacementChunks)){
    diffText=params.ReplacementChunks.map((e,i)=>`# Chunk ${i+1}\n${String(e?.ReplacementContent||'')}`).join('\n\n');
   }
   const diff=String(diffText).slice(0,64*1024);
   const changes=filePath?[{path:filePath,kind:{type:kindType},diff}]:[];
   this.notify(run,method,{item:{id:itemId,type:'fileChange',changes}});
   return;
  }
  if(name==='search_web'||name==='read_url_content'||name==='fetch_url'){
   const query=String(params.query||params.Query||params.Url||params.url||name).slice(0,200);
   this.notify(run,method,{item:{id:itemId,type:'webSearch',query}});
   return;
  }
  if(name==='generate_image'||(name==='invoke_subagent'&&String(params.TypeName||'').toLowerCase()==='image-generator')){
   if(!done){
    this.notify(run,'item/started',{item:{id:itemId,type:'imageGeneration',status:'in_progress'}});
    return;
   }
   const paths=this.extractImagePaths(output);
   if(paths.length){
    paths.forEach((imgPath,idx)=>{
     this.notify(run,'item/completed',{item:{id:idx===0?itemId:`${itemId}-${idx}`,type:'imageGeneration',savedPath:imgPath}});
    });
    return;
   }
   if(errText){
    this.notify(run,'item/completed',{item:{id:itemId,type:'imageGeneration',failure:{message:errText}}});
    return;
   }
  }
  if(['invoke_subagent','define_subagent','manage_subagents','run_workflow','browser_subagent','swarm','send_message'].includes(name)){
   const toolMap={invoke_subagent:'spawnAgent',browser_subagent:'spawnAgent',send_message:'sendMessage',manage_subagents:'listAgents'};
   const tool=toolMap[name]||name;
   const promptText=String(params.Prompt||params.Description||params.Message||params.brief||'').slice(0,2000);
   this.notify(run,method,{item:{id:itemId,type:'collabAgentToolCall',tool,status:done?(errText?'failed':'completed'):'inProgress',prompt:promptText||null,agentStatus:done?(errText?'failed':'completed'):'running',role:String(params.Role||params.TypeName||params.name||''),output:output.slice(0,8192),error:errText||null,durationMs}});
   return;
  }
  if(name.startsWith('mcp_')||info.server){
   const server=String(info.server||name.split('_')[1]||'mcp');
   const toolName=info.server?name:name.replace(/^mcp_[^_]+_/,'');
   this.notify(run,method,{item:{id:itemId,type:'mcpToolCall',server,tool:toolName,arguments:params,status:done?(errText?'failed':'completed'):'inProgress',result:done&&output?{content:[{type:'text',text:output.slice(0,16384)}]}:null,error:errText?{message:errText}:null,durationMs}});
   return;
  }
  let label=name;
  if(name==='read_file'||name==='view_file'){const p=String(params.Path||params.AbsolutePath||params.file_path||'');label=p?`读取 ${path.basename(p)}`:'读取文件';}
  else if(name==='view_file_outline'||name==='view_code_item'){const p=String(params.AbsolutePath||params.File||'');label=p?`查看代码结构 ${path.basename(p)}`:'查看代码结构';}
  else if(name==='grep_search'){const q=String(params.Query||params.query||'').slice(0,40);label=q?`搜索 ${q}`:'代码搜索';}
  else if(name==='find_by_name'){const p=String(params.Pattern||params.pattern||'').slice(0,40);label=p?`查找 ${p}`:'查找文件';}
  else if(name==='list_dir'){const d=String(params.DirectoryPath||'');label=d?`查看目录 ${path.basename(d)||d}`:'查看目录';}
  else if(name==='schedule'){label='设置定时任务';}
  const contentItems=done&&output?[{type:'inputText',text:output.slice(0,16384)}]:null;
  this.notify(run,method,{item:{id:itemId,type:'dynamicToolCall',tool:label,arguments:params,contentItems,success:done?!errText:null,error:errText||null,durationMs}});
 }
 event(run,event){
  const s=run.session;
  const native=event.session_id||event.conversation_id||event.result?.conversation_id||event.step_update?.conversation_id;
  if(native&&/^[a-f0-9-]{36}$/i.test(native)){s.nativeSession=native;this.saveSession(s);}
  if(this.provider==='claude'){
   if(event.type==='stream_event'){
    const delta=event.event?.delta;if(delta?.type==='text_delta')this.delta(run,delta.text||'');
    const block=event.event?.content_block;if(block?.type==='tool_use')this.tool(run,block.id,block.name,false);
    if(event.event?.type==='content_block_stop'){};
   }
   if(event.type==='assistant')for(const block of event.message?.content||[]){if(block.type==='text'&&!run.text)this.delta(run,block.text||'');if(block.type==='tool_use')this.tool(run,block.id,block.name,false);}
   if(event.type==='user')for(const block of event.message?.content||[])if(block.type==='tool_result')this.tool(run,block.tool_use_id,'工具执行',true);
   if(event.type==='result'){run.failed=Boolean(event.is_error);run.result=typeof event.result==='string'?event.result:run.text;}
  }else{
   if(event.event==='error'){
    const rawErr=typeof event.error==='string'?event.error:(event.error?.message||event.message||'');
    const mapped=cliFailureMessage(rawErr)||(rawErr?String(rawErr).slice(0,300):'');
    if(mapped)run.failureMessage=mapped;
    if(event.fatal){
     run.failed=true;run.stdinOpen=false;this.retireWarm(run.threadId,true);
     this.finish(run,'failed',run.failureMessage||'Antigravity 执行出错');
    }
    return;
   }
   if(event.event==='step_update'){
    const step=event.step_update||{};
    if(step.usage)this.emitUsage(run,step.usage);
    const isThought=['thought','thinking','reasoning'].includes(String(step.step_type||'').toLowerCase())||Boolean(step.thought_delta||step.thinking_delta);
    if(isThought){
     const rItemId=`${run.id}-reasoning-${step.step_index??run.part}`;
     const rDelta=String(step.thought_delta||step.thinking_delta||step.text_delta||'');
     if(rDelta){
      const nextR=(run.reasoningTexts.get(rItemId)||'')+rDelta;
      run.reasoningTexts.set(rItemId,nextR);
      this.notify(run,'item/reasoning/summaryTextDelta',{itemId:rItemId,delta:rDelta,summaryIndex:0});
     }
     if(step.state==='DONE'){
      const finalR=run.reasoningTexts.get(rItemId)||String(step.thought||step.thinking||step.text||'');
      if(finalR.trim()){
       this.notify(run,'item/completed',{item:{id:rItemId,type:'reasoning',summary:[finalR.trim()],content:[]}});
      }
     }
    }
    if(step.step_type==='agent_response'&&!run.awaitingAskQuestion){
     const itemId=`${run.id}-step-${step.step_index??run.part}`;
     if(step.text_delta){
      const nextText=(run.stepTexts.get(itemId)||'')+String(step.text_delta);
      run.stepTexts.set(itemId,nextText);
      run.text=nextText;run.lastMessageItemId=itemId;run.lastMessageText=nextText;
      this.notify(run,'item/agentMessage/delta',{itemId,delta:String(step.text_delta)});
     }
     if(step.state==='DONE'){
      let stepText=run.stepTexts.get(itemId)||'';
      if(!stepText){
       const fallback=String(step.text||step.content||step.response||'');
       if(fallback){stepText=fallback;run.stepTexts.set(itemId,stepText);run.text=stepText;}
      }
      const cleanedStep=stepText.replace(/\[\[ask:[\s\S]*?(?:\]\]|$)/g,'').trim();
      if(stepText.trim()){
       run.lastMessageItemId=itemId;run.lastMessageText=stepText;
       if(cleanedStep){
        this.notify(run,'item/completed',{item:{id:itemId,type:'agentMessage',text:cleanedStep,phase:'commentary'}});
       }
      }
     }
    }
    if(step.step_type==='tool')this.mapAntigravityTool(run,step);
   }
   if(event.event==='result'){
    const res=event.result||{};
    if(res.usage)this.emitUsage(run,res.usage);
    run.completedResults+=1;
    const status=String(res.status||'').toUpperCase();
    if(status==='INTERRUPTED'||status==='CANCELED'){
     run.stdinOpen=false;this.retireWarm(run.threadId,false);try{run.child?.stdin?.end();}catch{}
     this.finish(run,'interrupted','');
     return;
    }
    if(status!=='SUCCESS'){
     run.failed=true;
     run.failureMessage=cliFailureMessage(res.error)||(res.error?String(res.error).slice(0,300):'')||run.failureMessage||'Antigravity 执行失败，请重试';
     run.stdinOpen=false;this.retireWarm(run.threadId,true);
     this.finish(run,'failed',run.failureMessage);
     return;
    }
    const finalText=typeof res.response==='string'&&res.response.trim()?res.response:(run.lastMessageText||run.text);
    run.result=finalText;
    if(run.awaitingAskQuestion){
     return;
    }
    const askDirective=this.extractAskDirective(finalText);
    if(askDirective&&run.stdinOpen&&run.child?.stdin?.writable){
     run.awaitingAskQuestion=true;
     const reqId=`agy-ask-tag-${run.id}-${run.completedResults}`;
     this.pendingRequests.set(reqId,{run,questions:askDirective.questions});
     this.emit('request',{id:reqId,method:'item/tool/requestUserInput',params:{threadId:run.threadId,turnId:run.id,questions:askDirective.questions}});
     return;
    }
    if(run.completedResults>=run.expectedResults){
     run.stdinOpen=false;
     this.parkWarm(run);
     const cleanFinal=String(finalText||'').replace(/\[\[ask:[\s\S]*?(?:\]\]|$)/g,'').trim();
     this.finish(run,'completed',cleanFinal,run.lastMessageItemId||`${run.id}-final`);
    }
   }
  }
 }
 delta(run,text){run.text+=text;this.notify(run,'item/agentMessage/delta',{itemId:run.itemId,delta:text});}
 tool(run,id,name,done){this.notify(run,done?'item/completed':'item/started',{item:{id:String(id||crypto.randomUUID()),type:'commandExecution',command:String(name||'工具执行').slice(0,100),aggregatedOutput:'',exitCode:done?0:null}});}
 finish(run,status,text,itemId=run.itemId){if(run.settled)return;run.settled=true;run.stdinOpen=false;run.diagnostics='';this.runs.delete(run.id);
  if(status==='completed')this.notify(run,'item/completed',{item:{id:itemId,type:'agentMessage',text,phase:'final_answer'}});
  this.notify(run,'turn/completed',{turn:{id:run.id,status,error:status==='failed'?{message:text}:undefined}});
 }
 kill(run){if(!run.child)return;try{process.kill(-run.child.pid,'SIGTERM');}catch{run.child.kill();}const timer=setTimeout(()=>{try{process.kill(-run.child.pid,'SIGKILL');}catch{}},1500);timer.unref?.();}
 close(){this.closed=true;for(const id of [...this.warmProcs.keys()])this.retireWarm(id,true);for(const run of this.runs.values()){run.stopped=true;run.stdinOpen=false;this.kill(run);}this.runs.clear();}
 respond(id,result){
  const pending=this.pendingRequests.get(id);
  if(!pending)return;
  this.pendingRequests.delete(id);
  const {run,questions}=pending;
  if(!run||run.stopped||run.settled||!run.stdinOpen||!run.child?.stdin?.writable)return;
  const answers=result?.answers&&typeof result.answers==='object'?result.answers:{};
  const lines=questions.map((q,idx)=>{
   const list=Array.isArray(answers[q.id]?.answers)?answers[q.id].answers:[];
   const value=list.filter(Boolean).join('、');
   return questions.length>1?`${idx+1}. ${q.question}：${value||'未填写'}`:(value||'未填写');
  });
  const content=lines.join('\n').trim();
  if(!content)return;
  run.awaitingAskQuestion=false;
  run.expectedResults=Math.max(run.expectedResults,run.completedResults)+1;
  const replyText=`用户已提交上述选择/回答：\n${content}`;
  try{run.child.stdin.write(JSON.stringify({event:'user',message:{content:replyText}})+'\n');}catch{}
 }
}
module.exports={ProviderRuntime,CliAgentClient,cliFailureMessage};
