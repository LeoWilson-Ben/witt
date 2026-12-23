// Isolated browser benchmark. The API, stream and history are all synthetic.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const web = path.resolve(process.env.WEB_ROOT || path.join(__dirname, "../web"));
const id = "00000000-0000-4000-8000-000000000001";
const conversation = {id, title:"测试", model:"gpt-6.1-sol", updatedAt:new Date().toISOString()};
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || "/opt/google/chrome/chrome", args:["--no-sandbox"]});
  try {
    const page = await browser.newPage({viewport:{width:390,height:844}});
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor(){ super(); window.source = this; }
        close(){}
      };
    });
    let reads = 0, videos = 0;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.host !== "witt.test") return route.abort();
      if (url.pathname.endsWith("boot-intro.mp4")) videos++;
      if (url.pathname.startsWith("/vault-api/")) {
        const api = url.pathname.slice(11);
        if (process.env.DEBUG_PERF) console.log(api,route.request().method());
        let json = {};
        if (api === "auth/status") json = {authenticated:true,principal:{}};
        if (api === "chat/conversations") json = {conversations:[conversation]};
        if (api === "chat/conversations/"+id && route.request().method() === "GET") {
          reads++;
          if (process.env.BASELINE || reads>1) return route.fulfill({json:{}});
          json = {conversation:{...conversation,messages:[{role:"user",id:"initial",text:"恢复成功"}]}};
        }
        return route.fulfill({json});
      }
      const file = path.resolve(web,url.pathname.slice(7) || "index.html");
      return file.startsWith(web+path.sep) && fs.existsSync(file) ? route.fulfill({path:file}) : route.abort();
    });
    await page.goto("https://witt.test/vault/");
    await page.waitForFunction(() => !!window.source,null,{timeout:5000});
    if (!process.env.BASELINE) {
      await page.waitForSelector("#messageList .user",{timeout:12000});
      assert.equal(reads,1);
      assert.ok(videos > 0, "browser loads the intro in parallel");
      await page.waitForSelector("#bootScreen",{state:"detached",timeout:5000});
    }
    console.log(await page.evaluate(async meta => {
      window.DropVaultAndroid.requestConversation = () => {};
      window.DropVaultAndroid.requestConversationDelta = () => {};
      const frame = () => new Promise(requestAnimationFrame);
      const messages = Array.from({length:120},(_,i)=>({
        id:"msg"+i,createdAt:meta.updatedAt,status:"completed",role:i%2?"assistant":"user",
        text:i%2?"### 已完成\n测试内容".repeat(20):"这是长对话测试。".repeat(25),
        stream:i%2?Array.from({length:i===119?220:40},(_,j)=>({
          id:"step"+j,kind:"command",label:"检查第"+j+"项",status:"completed",hasDetails:true
        })):[]
      }));
      const last = messages.at(-1);
      last.status="running";
      last.stream.push({id:"tail",kind:"message",phase:"final_answer",status:"running",text:"正在输出"});
      const snapshot = JSON.stringify({conversation:{...meta,messages,totalMessages:120,messageOffset:0}});
      const t = performance.now();
      source.dispatchEvent(new MessageEvent("snapshot",{data:snapshot}));
      const list = document.querySelector("#messageList");
      void list.offsetHeight;
      const loadMs = Math.round(performance.now()-t);
      const nodes = list.querySelectorAll("*").length;
      await frame(); await frame();
      const samples = [];
      for(let i=0;i<12;i++){
        last.stream.at(-1).text+="更新";
        const data = JSON.stringify({conversation:meta,messages:[last],replaceFrom:119,totalMessages:120});
        await frame();
        const start = performance.now();
        source.dispatchEvent(new MessageEvent("delta",{data}));
        await frame();
        void list.offsetHeight;
        samples.push(performance.now()-start);
      }
      if (!list.lastElementChild.textContent.includes("更新".repeat(12))) throw Error("stream "+JSON.stringify([list.children.length,list.lastElementChild.textContent.slice(-100),samples,loadMs,nodes]));
      const details = list.querySelector(".completed-process");
      details.open=true;
      await frame(); await frame();
      if (details.querySelectorAll("[data-inline-detail]").length!==40) throw Error("details");
      const group = list.querySelector(".assistant.running .stream-action-group");
      group.open=true;
      await frame(); await frame();
      if (group.querySelectorAll("[data-inline-detail]").length!==220) throw Error("live details");
      group.open = false;
      await frame(); await frame();
      const input = document.querySelector("#messageInput");
      input.value="继续";
      input.dispatchEvent(new Event("input"));
      let sent;
      window.DropVaultAndroid.sendChatMessageWithRequestId = () => {sent=performance.now()};
      const click=performance.now();
      document.querySelector("#sendButton").click();
      if (!sent) throw Error("send");
      return {loadMs,nodes,frameMs:Math.round(samples.sort((a,b)=>a-b)[6]),sendMs:Math.round(sent-click)};
    }, conversation));
    assert.deepEqual(errors,[]);
  } finally {await browser.close()}
})().catch(e=>{ console.error(e);process.exitCode=1 });
