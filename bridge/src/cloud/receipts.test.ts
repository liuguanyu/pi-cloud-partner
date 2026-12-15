import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputReceipts } from "./receipts.ts";
import { materializeBlobs } from "./attachments.ts";

const task = "t_" + "a".repeat(32);
const id = "b".repeat(32);

test("重复点击与重启后重发仅投递一次", async t => {
  const dir=mkdtempSync(join(tmpdir(),"pcp-send-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receipts=new InputReceipts(dir);
  let count=0;
  const states:string[]=[];
  const report=(s:string)=>{states.push(s)};
  const send=async (dispatch:()=>void)=>{dispatch();count++};
  await Promise.all([receipts.deliver(task,id,report,send),receipts.deliver(task,id,report,send)]);
  await new InputReceipts(dir).deliver(task,id,report,send);
  assert.equal(count,1);
  assert.deepEqual(states,["received","received","accepted","accepted"]);
});

test("附件失败允许重试，RPC 中断后禁止重复执行",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"pcp-send-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receipts=new InputReceipts(dir);
  const states:string[]=[];
  const report=(s:string)=>{states.push(s)};
  await receipts.deliver(task,id,report,async()=>{throw Error("offline")});
  await receipts.deliver(task,id,report,async dispatch=>{dispatch();throw Error("lost")});
  await receipts.deliver(task,id,report,async()=>assert.fail());
  assert.deepEqual(states,["received","failed","received","unknown","unknown"]);
});

test("续聊下载使用裸 ID，图片传给 pi，文件使用唯一相对路径", async t=>{
  const dir=mkdtempSync(join(tmpdir(),"pcp-files-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const urls:string[]=[];
  t.mock.method(globalThis,"fetch",async (url:string)=>{urls.push(url);return new Response("file")});
  const blobId="b_"+id;
  const options={workspace:dir,deviceToken:"mock",baseUrl:"https://mock.invalid",strict:true};
  const file={blobId,name:"doc.txt",mimeType:"text/plain"};
  const result=await materializeBlobs([file,file,{blobId,mimeType:"image/png"}], options);
  assert.equal(urls[0],options.baseUrl+"/blob/"+id);
  assert.equal(result.images[0]?.data,Buffer.from("file").toString("base64"));
  assert.notEqual(result.notes[1],result.notes[2]);
  assert.equal(readFileSync(join(dir,result.notes[1]!.slice(2).split("（")[0]!),"utf8"),"file");
});
