 const assert=require('node:assert/strict');
 const fs=require('node:fs');
 const os=require('node:os');
 const path=require('node:path');
 const {EventEmitter}=require('node:events');
 const {CodexAccountService}=require('../backend/codex-account-service');
 const {loadCodexProfiles}=require('../backend/core/config');
 (async()=>{
  const replies=[];
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'witt-codex-accounts-'));
  const changed=[];
  const service=new CodexAccountService({
   profiles:{},
   accountsRoot:path.join(root,'accounts'),
   workDir:root,
   onProfilesChanged:(evt)=>changed.push(evt),
   sendJson:(_res,status,body)=>replies.push({status,body}),
  });
  service.profiles=Object.fromEntries(['default','xuanyu','account4'].map(id=>[id,{id,label:id,codexHome:path.join(root,id),workDir:root}]));
  const read=[];
  service.readProfile=async profile=>{read.push(profile.id);if(profile.id==='xuanyu')throw Error('workspace routing discovery unauthorized (401)');return service.publicAccount(profile,profile.id==='default'?{account:{type:'chatgpt',email:'test@example.invalid'}}:null)};
  await service.list({},null,[{id:'claude',provider:'claude'}]);
  assert.equal(replies[0].status,200);assert.deepEqual(read,['default','xuanyu','account4']);
  const accounts=replies[0].body.accounts;
  assert.equal(accounts.length,4);assert.equal(accounts[0].authenticated,true);assert.equal(accounts[0].deletable,false);
  assert.equal(accounts[1].authenticationRequired,true);assert.equal(accounts[1].deletable,true);
  assert.equal(accounts[1].readError,'该账号授权已失效，请重新登录');assert.equal(accounts[2].authenticated,false);
  assert(!JSON.stringify(replies).includes('workspace routing'));
  replies.length=0;read.length=0;await service.list({},['default']);
  assert.deepEqual(read,['default']);assert.equal(replies[0].body.accounts.length,1);
  service.readProfile=async()=>{throw Error('private diagnostic that must not be returned')};
  replies.length=0;await service.list({},['account4']);
  assert.equal(replies[0].status,200);assert.equal(replies[0].body.accounts[0].authenticationRequired,false);
  assert(!JSON.stringify(replies).includes('private diagnostic'));

  // Test dynamic multi-GPT account creation, cancel cleanup, persistence, and deletion
  service.client=()=>Object.assign(new EventEmitter(),{
   start:async()=>{},
   request:async(method)=>method==='account/login/start'?{loginId:'login-1',verificationUrl:'https://auth.openai.com/device',userCode:'ABCD-1234'}:{},
   close:()=>{},
  });
  replies.length=0;
  await service.createAndStartLogin({});
  assert.equal(replies[0].status,200);
  const createdId=replies[0].body.profile;
  assert.match(createdId,/^gpt-\d+$/);
  assert.ok(service.profiles[createdId]);
  assert.equal(changed.at(-1).added.id,createdId);

  // Cancel without auth.json removes empty dynamic profile
  replies.length=0;
  await service.cancelLogin({},createdId);
  assert.equal(replies[0].status,200);
  assert.equal(service.profiles[createdId],undefined);
  assert.equal(changed.at(-1).removed,createdId);

  // Create two authenticated dynamic GPT accounts and verify loadCodexProfiles discovers both
  replies.length=0;
  await service.createAndStartLogin({});
  const firstId=replies[0].body.profile;
  fs.writeFileSync(path.join(service.profiles[firstId].codexHome,'auth.json'),'{"ok":true}');
  replies.length=0;
  await service.createAndStartLogin({});
  const secondId=replies[0].body.profile;
  assert.notEqual(firstId,secondId);
  fs.writeFileSync(path.join(service.profiles[secondId].codexHome,'auth.json'),'{"ok":true}');
  const loaded=loadCodexProfiles(root,{},path.join(root,'accounts'));
  assert.ok(loaded[firstId] && loaded[secondId]);

  // Default account can start login/relogin, but cannot be deleted
  replies.length=0;
  await service.startLogin({},'default');
  assert.equal(replies[0].status,200);
  assert.equal(replies[0].body.profile,'default');
  await service.cancelLogin({},'default');

  replies.length=0;
  await service.deleteAccount({},'default');
  assert.equal(replies[0].status,400);

  // Deleting dynamic account removes directory and profile
  replies.length=0;
  await service.deleteAccount({},firstId);
  assert.equal(replies[0].status,200);
  assert.equal(replies[0].body.deleted,firstId);
  assert.equal(service.profiles[firstId],undefined);
  assert.equal(fs.existsSync(path.join(root,'accounts',firstId)),false);

  fs.rmSync(root,{recursive:true,force:true});
  console.log('PASS account failure isolation, dynamic multi-GPT login/delete, allowed profiles, safe errors');
 })().catch(e=>{console.error(e);process.exitCode=1});
