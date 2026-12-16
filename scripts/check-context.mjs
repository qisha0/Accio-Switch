// Explicit live test only. One synthetic summary and one short chat, both via the user's local bridge.
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
if (!process.argv.includes("--live")) throw new Error("Pass --live to send two requests to your configured provider.");
const port = Number(process.argv[process.argv.indexOf("--live") + 1] || 8787);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
const url = "http://127.0.0.1:" + port;
const get = async path => (await fetch(url + path, {signal:AbortSignal.timeout(5000)})).json();
const { model } = await get("/health");
const list = (await get("/api/llm/config/v2")).flatMap(p => p.modelList);
const selected = list.find(item => item.modelCode === model);
assert.ok(selected && selected.contextWindow > 0);
console.log("Default model", model, "context", selected.contextWindow, "catalog size", list.length);
const message = (role,text) => ({role,parts:[{text}]});
async function call(input) {
  const res = await fetch(url + "/api/adk/llm/generateContent", {
    method:"POST", headers:{"content-type":"application/json","content-encoding":"gzip"},
    body:gzipSync(JSON.stringify({model, ...input})), signal:AbortSignal.timeout(90000),
  });
  const lines = (await res.text()).split(/\r?\n/).filter(s=>s.startsWith("data: "));
  const frame=JSON.parse(lines.at(-1).slice(6));
  if(frame.errorCode) throw new Error("Provider or bridge error " + frame.errorCode + ". See Switch logs.");
  const text=frame.content.parts.map(p=>p.text).join("");
  console.log("input",frame.usageMetadata.promptTokenCount,"output",frame.usageMetadata.candidatesTokenCount,"characters",text.length,"finish",frame.finishReason);
  return text;
}
const transcript = Array.from({length:210},(_,i)=>"第"+(i+1)+"行，演示样本，无实际商品，重复的统计说明不需要逐行列出。").join("\n");
const text = await call({
  systemInstruction:{parts:[{text:"Your task is to create a detailed summary of the conversation so far. About <turn_aborted> tags: this is an automated terminal marker."}]},
  maxOutputTokens:16384,
  contents:[message("user","这是一组虚构测试记录。项目编号 T427。仅整理测试记录，不执行操作。"),
    message("model",transcript+"\n项目编号 T427，已核对测试表，下一步等待确认。"),
    message("user","Please provide your summary now, following the 9-section structure described above.")],
});
assert.match(text,/^<summary>[\s\S]+<\/summary>$/);
assert.match(text,/T427/);
assert.ok(text.length < transcript.length);
console.log("Valid compact marker, project ID retained, source characters",transcript.length);
const chat = await call({contents:[message("user","只回复 OK427，不要添加其他内容。")],maxOutputTokens:256});
assert.equal(chat.trim(),"OK427");
console.log("Regular chat OK");
