const assert = require("node:assert/strict");
const test = require("node:test");
const { gzipSync } = require("node:zlib");
const { EventEmitter, once } = require("node:events");
const { Readable } = require("node:stream");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

// Run the actual Electron handler without opening windows, touching the profile or using the network.
const defaultModel = "demo/default";
function fixture(electron = {}) {
  const calls = [];
  const app = { on() {}, isReady: () => false, requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => {}) };
  const scope = {
    process: { env: {}, platform: "win32" }, Buffer, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval,
    require: id => id === "electron" ? { app, ...electron } : require(id),
    fetch: async (url, options) => {
      calls.push({ url, ...options });
      if (!url.endsWith("/chat/completions")) return new Response(null, { status: 204 });
      const { model, messages } = JSON.parse(options.body);
      if (![defaultModel, "demo/extra"].includes(model)) return new Response("unknown model", { status: 404 });
      if (!messages.length) return new Response("empty messages", { status: 400 });
      return Response.json({ model, choices: [{ message: { content: "hello back" } }] });
    },
  };
  vm.runInNewContext(readFileSync(require.resolve("./main.cjs"), "utf8") +
    '\napiKey = "dummy"; config.model = "' + defaultModel + '"; config.cachedModels = [{ id: "demo/extra" }];', scope);
  async function send(input, encoding = "", url = "/api/adk/llm") {
    const body = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
    const req = Object.assign(Readable.from([encoding === "gzip" && !Buffer.isBuffer(input) ? gzipSync(body) : body]),
      { method: "POST", url, headers: { "content-encoding": encoding } });
    const res = Object.assign(new EventEmitter(), {
      text: "", writeHead() { this.headersSent = true; },
      write(data) { this.text += data; }, end(data) { if (data) this.write(data); this.emit("finish"); },
    });
    const done = once(res, "finish");
    await scope.handleBridge(req, res);
    await done;
    return res.text;
  }
  return { send, calls, scope };
}

test("proxy verification follows the current Accio process, listener and gateway after 2 MiB of activity", async t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "switch-status-"));
  const file = path.join(dir, "sdk.log");
  t.after(() => { fs.unlinkSync(file); fs.rmdirSync(dir); });
  const startup = (timestamp, port) => JSON.stringify({
    timestamp, message: "[Gateway] Config: gatewayBaseUrl=http://127.0.0.1:" + port + ","
  }) + "\n";
  const activity = (JSON.stringify({ message: "x".repeat(4096) }) + "\n").repeat(620);
  const check = () => {
    const { scope } = fixture();
    scope.isAccioRunning = async () => true;
    scope.accioSdkLogPath = () => file;
    scope.getAccioProcess = async () => ({pid: 20, startedAt: 1000});
    vm.runInNewContext("bridgeServer = { listening: true, address: () => ({port: 8787}) }", scope);
    return scope;
  };
  const first = check();
  fs.writeFileSync(file, startup(1010, 8787));
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, true);
  fs.appendFileSync(file, activity);
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, true, "no false grey on refresh");
  const reopened = check();
  assert.equal((await reopened.runtimeStatus()).accioRoutingVerified, true, "Switch reopened mid-session");
  vm.runInNewContext("bridgeServer.listening = false", reopened);
  assert.equal((await reopened.runtimeStatus()).accioRoutingVerified, false);
  vm.runInNewContext("bridgeServer.listening = true; config.bridgePort = 8788", reopened);
  assert.equal((await reopened.runtimeStatus()).accioRoutingVerified, false);
  vm.runInNewContext("config.bridgePort = 8787", reopened);
  fs.appendFileSync(file, startup(1200, 9000) + activity);
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, false, "different gateway");
  fs.appendFileSync(file, startup(1300, 8787));
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, true);
  first.getAccioProcess = async () => ({pid: 21, startedAt: 1500});
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, false, "no inherited success");
  const pending = startup(1510, 8787);
  fs.appendFileSync(file, pending.slice(0, 20));
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, false);
  fs.appendFileSync(file, pending.slice(20));
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, true);
  fs.writeFileSync(file, '{"message":"new log"}\n');
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, true, "same session after log rollover");
  fs.appendFileSync(file, startup(1520, 9000));
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, false);
  first.getAccioProcess = async () => null;
  first.isAccioRunning = async () => false;
  assert.equal((await first.runtimeStatus()).accioRoutingVerified, false);
});
const chat = { contents: [{ role: "user", parts: [{ text: "hello" }] }] };
test("DeepSeek keeps the requested answer budget in emergency compression, retries only an empty truncated answer", async () => {
  const {scope,send} = fixture();
  vm.runInNewContext('config.baseUrl="https://api.deepseek.com/v1/"; config.model="deepseek-flash"',scope);
  const requests = [];
  scope.fetch = async (_,options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) return new Response('data: {"choices":[{"delta":{"reasoning_content":"private-draft"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
    return Response.json({choices:[{message:{content:"visible reply"},finish_reason:"stop"}]});
  };
  const result = await send({contents:Array.from({length:16},()=>({role:"user",parts:[{text:"x".repeat(12000)}]})),maxOutputTokens:12288});
  assert.equal(requests[0].max_tokens,12288);
  assert.equal(requests[0].thinking,undefined);
  assert.equal(requests.length,2);
  assert.equal(requests[1].thinking.type,"disabled");
  assert.equal(requests[1].max_tokens,12288);
  assert.doesNotMatch(result,/private-draft/);
  assert.match(result,/visible reply/);
});

test("no retry loops, no reasoning disclosure, no replay of tool calls or partial answers", async () => {
  const {scope,send} = fixture();
  vm.runInNewContext('config.baseUrl="https://api.deepseek.com"; config.model="deepseek-flash"',scope);
  let count = 0;
  const message = {reasoning_content:"private-draft",content:" "};
  scope.fetch = async (_,options) => {
    count++;
    assert.equal(JSON.parse(options.body).max_tokens,700);
    return Response.json({choices:[{message,finish_reason:"length"}]});
  };
  const input = {...chat,maxOutputTokens:700};
  const result = await send(input);
  assert.equal(count,2);
  assert.doesNotMatch(result,/private-draft/);
  assert.match(result,/no text or tool calls/);
  message.content = "partial";
  assert.match(await send(input),/partial/);
  assert.equal(count,3);
  message.content = null;
  message.tool_calls = [{id:"c",type:"function",function:{name:"demo",arguments:"{}"}}];
  const tools = await send(input);
  assert.doesNotMatch(tools,/private-draft/);
  assert.match(tools,/functionCall/);
  assert.equal(count,4);
});
test("saved keys follow provider and endpoint, including a legacy profile and a cold restart", async t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "switch-profiles-"));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value.split("").reverse().join("")),
    decryptString: bytes => bytes.toString().split("").reverse().join(""),
  };
  const legacy = {provider:"OpenAI Compatible",baseUrl:"https://alpha.invalid/v1",model:"demo/default"};
  fs.writeFileSync(path.join(dir,"config.json"), JSON.stringify(legacy));
  fs.writeFileSync(path.join(dir,"provider-key.bin"), safeStorage.encryptString("dummy-alpha"));
  const start = () => {
    const f = fixture({app:{getPath:()=>dir, on(){}, isReady:()=>false, requestSingleInstanceLock:()=>true,
      whenReady:()=>new Promise(()=>{})}, safeStorage});
    f.scope.loadConfig();
    return f;
  };
  const a = start();
  await a.send(chat);
  assert.equal(a.calls.at(-1).headers.authorization, "Bearer dummy-alpha");
  const b = {...legacy,provider:"Other OpenAPI"};
  a.scope.saveConfig(b);
  assert.match(await a.send(chat), /API key is not configured/);
  assert.equal(a.calls.length, 1);
  a.scope.saveConfig({...b,apiKey:"dummy-beta",model:"demo/extra"});
  a.scope.saveConfig({...b,baseUrl:"https://second.invalid",apiKey:"dummy-gamma"});
  const c = start();
  await c.send(chat);
  assert.equal(c.calls.at(-1).headers.authorization, "Bearer dummy-gamma");
  c.scope.saveConfig({...legacy,baseUrl:legacy.baseUrl+"/",apiKey:""});
  await c.send(chat);
  assert.equal(c.calls.at(-1).headers.authorization, "Bearer dummy-alpha");
  c.scope.saveConfig({...b, apiKey:""});
  await c.send(chat);
  assert.equal(c.calls.at(-1).headers.authorization, "Bearer dummy-beta");
  c.scope.saveConfig({...b,baseUrl:"https://unknown.invalid",apiKeyConfigured:true});
  assert.match(await c.send(chat), /API key is not configured/);
  assert.equal(c.calls.length,3);
  assert.doesNotMatch(fs.readFileSync(path.join(dir,"config.json"),"utf8"),/dummy-/);
});
const summaryInput = {
  systemInstruction: "Your task is to create a detailed summary of the conversation so far. About <turn_aborted> tags: this is an automated terminal marker.",
  contents: [...chat.contents, { role: "user", parts: [{ text: "Please provide your summary now, following the 9-section structure described above." }] }],
  maxOutputTokens: 16384,
};
test("a gateway retry keeps its original destination and auth across a provider change", async () => {
  const {scope,send} = fixture();
  vm.runInNewContext('config.baseUrl="http://127.0.0.1:3425/v1"; config.model="deepseek/deepseek-flash"',scope);
  const attempts = [];
  scope.fetch = async (url,options) => {
    attempts.push({url, auth:options.headers.authorization, body:JSON.parse(options.body)});
    if (attempts.length === 1) {
      vm.runInNewContext('config={...config,baseUrl:"https://api.deepseek.com"};apiKey="replacement"',scope);
      return Response.json({choices:[{message:{content:null},finish_reason:"length"}]});
    }
    return Response.json({choices:[{message:{content:"gateway reply"},finish_reason:"stop"}]});
  };
  assert.match(await send(chat),/gateway reply/);
  assert.equal(attempts.length,2);
  for (const attempt of attempts) {
    assert.equal(attempt.url, "http://127.0.0.1:3425/v1/chat/completions");
    assert.equal(attempt.auth,"Bearer dummy");
    assert.equal(attempt.body.thinking,undefined);
  }
});

test("DeepSeek summary keeps its own limit, independent of chat compression", async () => {
  const {scope,send} = fixture();
  vm.runInNewContext('config.baseUrl="https://api.deepseek.com";config.model="deepseek-flash";config.summaryMaxTokens=1024',scope);
  const requests = [];
  scope.fetch = async (_,options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({choices:[{message:{content:"<summary>done</summary>"},finish_reason:"stop"}]});
  };
  assert.match(await send(summaryInput),/done/);
  assert.equal(requests[0].max_tokens,1024);
  assert.equal(requests[0].thinking.type,"disabled");
  await send(chat);
  assert.equal(requests[1].max_tokens,16384);
  assert.equal(requests[1].thinking,undefined);
});

test("per-model context including overrides and unknown models is advertised by the real route", async () => {
  const { scope, send } = fixture();
  vm.runInNewContext(`config.cachedModels = [
    {id:"demo/default",contextWindow:1000000}, {id:"small",contextWindow:272000}, "legacy"
  ]; config.contextOverrides = {small: 160000};`, scope);
  const list = async () => JSON.parse(await send({}, "", "/api/llm/config/v2"))[0].modelList.map(m => m.contextWindow);
  assert.deepEqual(await list(), [1000000,160000,128000]);
  vm.runInNewContext("config.contextOverrides = {small: 999999}", scope);
  assert.deepEqual(await list(), [1000000,272000,128000]);
});
test("DeepSeek direct uses documented capacity for legacy model entries, without changing other gateways", async () => {
  const {scope,send} = fixture();
  vm.runInNewContext(`config.baseUrl = "https://api.deepseek.com/v1/"; config.model = "deepseek-flash";
    config.cachedModels = [{id: config.model, ownedBy:"deepseek"}, "deepseek-v4-pro", {id:"future"}]`, scope);
  const windows = async () => JSON.parse(await send({}, "", "/api/llm/config/v2"))[0].modelList.map(m => m.contextWindow);
  assert.deepEqual(await windows(), [1000000,1000000,128000]);
  vm.runInNewContext('config.baseUrl="https://api.deepseek.com"; config.contextOverrides={"deepseek-flash":256000}',scope);
  assert.deepEqual(await windows(), [256000,1000000,128000]);
  vm.runInNewContext('config.cachedModels[0].contextWindow=131072',scope);
  assert.deepEqual(await windows(), [131072,1000000,128000]);
  vm.runInNewContext('config.baseUrl="https://api.deepseek.com.example.org/v1"', scope);
  assert.deepEqual(await windows(), [131072,128000,128000]);
});
test("local upgrade preserves the chosen model and cached list, even on incomplete provider data", async () => {
  const {scope,send} = fixture();
  vm.runInNewContext('config.cachedModels = ["demo/default", "keep"]; saveConfig = () => {};', scope);
  scope.fetch = async () => Response.json({data:[{id:"new", context_window:272000}]});
  await scope.fetchProviderModels({upgrade:true});
  const list = async () => JSON.parse(await send({}, "", "/api/llm/config/v2"))[0].modelList;
  assert.equal((await list())[0].contextWindow,128000);
  scope.fetch = async () => Response.json({data:[{id:"new"}, {id:defaultModel,context_length:1000000}]});
  await scope.fetchProviderModels({upgrade:true});
  assert.deepEqual((await list()).map(m=>[m.modelName,m.contextWindow,m.isDefault]),[[defaultModel,1000000,true],["keep",128000,false]]);
});
test("Work summary budget only affects automatic compaction, including gzip", async () => {
  const { scope, calls, send } = fixture();
  const reply = await send(summaryInput, "gzip");
  assert.equal(JSON.parse(calls[0].body).max_tokens, 2000);
  assert.match(reply, /<summary>hello back<\/summary>/);
  vm.runInNewContext("config.summaryMaxTokens = 850", scope);
  await send(summaryInput);
  assert.equal(JSON.parse(calls[1].body).max_tokens, 850);
  await send({ ...summaryInput, maxOutputTokens: 600 });
  assert.equal(JSON.parse(calls[2].body).max_tokens, 600);
  const normal = await send({ ...summaryInput, systemInstruction: "Create product reports." });
  assert.equal(JSON.parse(calls[3].body).max_tokens, 16384);
  assert.doesNotMatch(normal, /<summary>/);
});
test("a provider ignoring max_tokens cannot return a huge or malformed compact marker", async () => {
  const { scope, send } = fixture();
  scope.fetch = async () => Response.json({ choices: [{message:{content:"<summary>"+"中".repeat(25000)}, finish_reason:"length"}] });
  const reply = await send({ ...summaryInput, operationType:"compaction_summary" });
  const frame = JSON.parse(reply.split("data: ")[1]);
  const text = frame.content.parts[0].text;
  assert.match(text, /^<summary>[^<>]+<\/summary>$/s);
  assert.ok(text.length < 4200);
  assert.equal(frame.finishReason, "STOP");
});
for (const [model, encoding, expected] of [
  ["1Helix-AbCd1234", "", defaultModel],
  ["1Drift-AbCd1234", "gzip", defaultModel],
  ["auto", "gzip", defaultModel],
  ["demo/extra", "gzip", "demo/extra"],
]) {
  test("chat " + model + " " + encoding, async () => {
    const { send, calls } = fixture();
    const reply = await send({ ...chat, model }, encoding);
    assert.match(reply, /hello back/);
    assert.equal(calls.length, 1);
    const request = JSON.parse(calls[0].body);
    assert.equal(request.model, expected);
    assert.equal(request.messages[0].content, "hello");
  });
}
test("compressed model routing is handled locally, other tools retain compressed bytes", async () => {
  const { send, calls } = fixture();
  const url = "/api/tool/rlab/call?version=2";
  const response = await send({ function: "model_routing" }, "gzip", url);
  assert.equal(JSON.parse(response).data.payload.modelCode, defaultModel);
  assert.equal(calls.length, 0);
  const body = gzipSync('{"function":"other"}');
  await send(body, "gzip", url);
  assert.deepEqual(calls[0].body, body);
  assert.equal(calls[0].headers["content-encoding"], "gzip");
});
test("malformed gzip never reaches a provider", async () => {
  const { send, calls } = fixture();
  assert.match(await send(Buffer.from([31,139,8]), "gzip"), /errorCode/);
  assert.equal(calls.length, 0);
});

test("Work 0.42 scope/domain decision with empty contents becomes a classification request", async () => {
  const { send, calls } = fixture();
  const questions = {
    scope: { type: "choice", instructions: "What scope?", criteria: { single: "single task", unclear: "unknown" } },
    domain: { type: "choice", instructions: "Which domain?", criteria: { general: "other" } },
  };
  await send({ model: "1Helix-AbCd1234", contents: [], properties: {
    decision_state: JSON.stringify({ current_request: "hello" }),
    decision_questions: JSON.stringify(questions),
  } }, "gzip", "/api/adk/llm/generateContent?test=1");
  const request = JSON.parse(calls[0].body);
  assert.equal(request.messages.length, 2);
  assert.equal(request.messages[0].role, "system");
  assert.match(request.messages[0].content, /answers/);
  assert.match(request.messages[0].content, /What scope/);
  assert.equal(JSON.parse(request.messages[1].content).current_request, "hello");
  assert.equal(request.tools, undefined);
});
test("unknown empty input is rejected before making a billable call", async () => {
  const { send, calls } = fixture();
  assert.match(await send({ contents: [] }), /errorCode/);
  assert.equal(calls.length, 0);
});
