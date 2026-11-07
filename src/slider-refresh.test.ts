import {it,expect,vi} from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createHash} from 'node:crypto';
import {JSDOM} from 'jsdom';import {createSlidexGuard} from './slidex-auto-try.js';
import type {IPage} from './types.js';
vi.mock('./browser/profile.js',()=>({loadProfileConfig:()=>({aliases:{}})}));
vi.mock('./browser/daemon-client.js',()=>({sendCommandFull:async(action:string,args:any)=>action==='chrome-call'?{data:[{id:1,url:'https://qn.taobao.com/home.htm/SellManage/all'}]}:{page:'original',data:{url:'https://qn.taobao.com/home.htm/SellManage/all'}}}));
it.each(['ok','failed','verification','missing','reset','human','human-failed'])('refreshes once on original page then handles %s',async(mode)=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slider-refresh-'));
 const dom=new JSDOM('<form><button>'+ (mode==='reset'?'重置':' 搜 索 ')+'</button></form>',{runScripts:'outside-only'});
 dom.window.document.querySelector('form')?.addEventListener('submit',e=>e.preventDefault());
 const w=dom.window;w.HTMLElement.prototype.getBoundingClientRect=()=>({width:100,height:30} as any);
 if(mode==='missing')w.document.body.innerHTML='';let clicks=0;w.document.querySelector('button')?.addEventListener('click',()=>{clicks++;});
 let visible=false,business=mode.startsWith('human')?1:0;
 if(mode.startsWith('human'))fs.writeFileSync(path.join(dir,createHash('sha256').update('Deep Toys').digest('hex')+'.read.retained.json'),JSON.stringify({page:'original'}));
 const raw={getActivePage:()=> 'original',setActivePage:()=>{},cdp:vi.fn(async()=>{}),wait:vi.fn(async()=>{}),evaluate:async(code:string)=>{
  if(code==='business'){business++;if(business===1){visible=true;throw Error('FAIL_SYS_USER_VALIDATE');}if(mode==='failed'||mode==='human-failed')throw Error('list not rendered');if(mode==='verification'){visible=true;throw Error('FAIL_SYS_USER_VALIDATE');}return [{id:'read'}];}
  if(code.includes('const buttons='))return w.eval(code);
  return {visible,url:'https://qn.taobao.com/home.htm/SellManage/all',key:'one'};
 },goto:()=>{throw Error('navigation forbidden');}} as unknown as IPage;
 const solve=vi.fn(async()=>{visible=false;return {passed:true,return_code:0};}),notify=vi.fn(async()=>true);
 try{const guard=createSlidexGuard(raw,{profile:'deep-toys',session:'test',entry:'qn/product-page',access:'read'},{directory:dir,solve,notify});
  const run=guard.run(()=>guard.page.evaluate('business'));
  if(['ok','reset','human'].includes(mode))await expect(run).resolves.toEqual([{id:'read'}]);else await expect(run).rejects.toThrow();
  expect(solve).toHaveBeenCalledTimes(mode.startsWith('human')?0:1);expect(notify).toHaveBeenCalledTimes(1);expect(clicks).toBe(mode==='missing'?0:1);expect(business).toBe(mode==='missing'?1:2);
  const paused=fs.readdirSync(dir).some(n=>n.endsWith('.paused.json'));expect(paused).toBe(!['ok','reset','human'].includes(mode));
  if(paused){const again=createSlidexGuard(raw,{profile:'deep-toys',session:'test',entry:'qn/product-page',access:'read'},{directory:dir,solve,notify});await expect(again.run(async()=>{throw Error('must not run');})).rejects.toThrow('已暂停');expect(notify).toHaveBeenCalledTimes(1);}
 }finally{dom.window.close();fs.rmSync(dir,{recursive:true,force:true});}
});
