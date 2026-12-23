// Simulated browser session only. Delay the event stream independently of HTTP reads.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const web = path.resolve(process.env.WEB_ROOT || path.join(__dirname, "../web"));
const rows = Array.from({length:34}, (_,i) => ({
  id:"00000000-0000-4000-8000-"+String(i+1).padStart(12,"0"),
  title:"对话"+i, updatedAt:new Date(1760000000000-i*1000).toISOString(),
  model:"gpt-6.1-sol", reasoning:"medium", accessMode:"danger-full-access",
  taskStatus:{state:"completed",label:"已完成"}
}));
const snapshot = (item,text) => ({conversation:{...item, messageOffset:118, totalMessages:120, hasMore:true,
  messages:[{id:item.id+"u",role:"user",text:item.title,createdAt:item.updatedAt},
    {id:item.id+"a",role:"assistant",text,createdAt:item.updatedAt,status:"completed",
     stream:Array.from({length:180},(_,i)=>({id:"step"+i,kind:"command",label:"步骤",status:"completed",hasDetails:true}))}]}});
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||"/opt/google/chrome/chrome",args:["--no-sandbox"]});
  try {
    const page=await browser.newPage({viewport:{width:1280,height:820}});
    const errors=[];
    let holdReads=false;
    page.on("pageerror",e=>errors.push(e.message));
    await page.addInitScript(() => {
      window.sources=[];
      window.EventSource=class extends EventTarget {
        constructor(url){super();this.url=url;sources.push(this)}
        close(){this.closed=true}
      };
    });
    await page.route("**/*",async route=>{
      const req=route.request(), u=new URL(req.url());
      if(u.host!=="witt.test")return route.abort();
      if(u.pathname.startsWith("/vault-api/")){
        const api=u.pathname.slice(11);
        let json={};
        if(api==="auth/status")json={authenticated:true,principal:{}};
        if(api==="chat/conversations")json={conversations:rows};
        const item=rows.find(x=>api==="chat/conversations/"+x.id);
        if(item && req.method()==="GET"){
          if(holdReads) return;
          await new Promise(resolve=>setTimeout(resolve,120));
          json=snapshot(item,"正文"+item.title);
        }
        return route.fulfill({json});
      }
      const file=path.resolve(web,u.pathname.slice(7)||"index.html");
      return file.startsWith(web+path.sep)&&fs.existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    await page.goto("https://witt.test/vault/");
    await page.waitForFunction(()=>window.sources.length>0);
    const emit=(item,text,index=-1)=>page.evaluate(([data,n])=>sources.at(n).dispatchEvent(
      new MessageEvent("snapshot",{data:JSON.stringify(data)})),[snapshot(item,text),index]);
    await emit(rows[0],"正文对话0");
    await page.waitForSelector("#bootScreen",{state:"detached"});
    const metrics=await page.evaluate(async ids=>{
      const wait = ms=>new Promise(r=>setTimeout(r,ms));
      const input=document.querySelector("#messageInput");
      input.value="保留草稿";
      const click=i=>document.querySelector('[data-open="'+ids[i]+'"]').click();
      async function switchTo(i){
        const start=performance.now();
        click(i);
        const clickMs=Math.round(performance.now()-start);
        const flashed=!document.querySelector("#welcome").hidden;
        while(!document.querySelector("#messageList").textContent.includes("正文对话"+i)){
          if(performance.now()-start>6500)throw Error("missing "+i);
          await wait(10);
        }
        return {clickMs,contentMs:Math.round(performance.now()-start),flashed};
      }
      const first=await switchTo(1);
      const back=await switchTo(0);
      if(input.value!=="保留草稿")throw Error("draft");
      const count=sources.length;
      click(0);
      return {first,back,reopened:sources.length-count};
    },rows.map(x=>x.id));
    console.log(metrics);
    if(!process.env.BASELINE){
      assert.equal(metrics.first.flashed,false);
      assert.equal(metrics.back.flashed,false);
      assert.equal(metrics.reopened,0);
      assert.ok(metrics.first.contentMs<2000 && metrics.back.contentMs<800);
      await page.evaluate(ids=>{WittUI.select(ids[2]);WittUI.select(ids[3]);},rows.map(x=>x.id));
      await emit(rows[3],"最新内容");
      await emit(rows[2],"旧内容",-2);
      await page.waitForTimeout(500);
      const list=await page.locator("#messageList").textContent();
      assert.ok(list.includes("最新内容")&&!list.includes("旧内容"));
      assert.equal(await page.evaluate(()=>WittUI.activeConversationId()),rows[3].id);
      // After a reload only IndexedDB can supply the previous turn. Hold both network paths.
      holdReads=true;
      await page.reload();
      await page.waitForFunction(()=>document.querySelector("#messageList").textContent.includes("最新内容"),null,{timeout:6000});
      await emit(rows[3],"服务器更新");
      assert.match(await page.locator("#messageList").textContent(),/服务器更新/);
      // Repeating the list refresh during a slow open must not replace its live stream.
      assert.equal(await page.evaluate(({id,rows})=>{
        WittUI.select(id);
        const before=sources.length;
        DropVault.onConversations(JSON.stringify({conversations:rows}));
        return sources.length-before;
      },{id:rows[5].id,rows}),0);
      await emit(rows[5],"新对话内容");
    }
    assert.deepEqual(errors,[]);
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
