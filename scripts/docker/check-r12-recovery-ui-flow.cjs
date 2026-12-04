// Real isolated recovery through both themes, including a committed claim whose response is lost.
const {chromium,origin,api,login,artifacts}=require('./check-r01-session.cjs');
const fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});let page;try{
  const state=JSON.parse(fs.readFileSync(artifacts+'/r12-batches.json'));
  const runFile=artifacts+'/r12-recovery-ui-state.json';
  const run=fs.existsSync(runFile)?JSON.parse(fs.readFileSync(runFile)):{tasks:[]};
  const save=()=>fs.writeFileSync(runFile,JSON.stringify(run,null,2));
  for(const theme of ['cel','data-dense']){
    const teacher=await login(browser,'m01-staff',process.env.R01_STAFF_PASSWORD,theme);page=teacher.page;
    const headers={authorization:'Bearer '+teacher.session.token,'x-cloud-workspace-id':state.workspaceId};
    const base='/admin/teaching/imports/'+state.small.batchId;
    const call=async(path)=>{const r=await teacher.context.request.get(api+path,{headers});assert.equal(r.status(),200);return r.json();};
    const mode=theme==='cel'?'expired_unclaimed':'delivery_lost';
    if(!run.targets){const candidates=await call(base+'/credential-recovery-candidates?mode='+mode+'&pageSize=500');run.targets=candidates.items.filter(row=>row.eligible).slice(0,2).map(row=>({username:row.username,userId:row.userId}));assert.equal(run.targets.length,2);save();}
    let task=run.tasks.find(item=>item.theme===theme);
    await page.goto(origin+base+(task?'?recoveryId='+task.id:''));
    await page.getByRole('heading',{name:'学员导入进度',exact:true}).waitFor();await page.getByRole('button',{name:'展开凭据恢复',exact:true}).click();
    if(!task){
      if(mode==='delivery_lost'){await page.getByRole('combobox',{name:'凭据恢复范围'}).click();await page.getByRole('option',{name:'已领取，但未取得文件',exact:true}).click();}
      for(const target of run.targets)await page.getByRole('checkbox',{name:'恢复'+target.username+'的凭据',exact:true}).click();
      await page.getByRole('button',{name:mode==='delivery_lost'?'未取得文件，重新生成所选凭据（2）':'重新生成所选凭据（2）',exact:true}).click();
      const dialog=page.getByRole('dialog',{name:'重新生成所选凭据',exact:true});await dialog.waitFor();
      assert(await dialog.getByText('平台无法完整观察目录外部改密。',{exact:false}).count());
      const confirm=dialog.getByRole('button',{name:'确认替换 2 人密码并生成新凭据',exact:true});assert(await confirm.isDisabled());
      await dialog.getByRole('checkbox',{name:'确认替换密码并撤销会话'}).click();
      await page.screenshot({path:artifacts+'/r12-recovery-'+theme+'-confirm.png'});
      const accepted=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===base+'/credential-recoveries');
      await confirm.click();const response=await accepted;assert.equal(response.status(),202);const body=await response.json();
      task={theme,id:body.id};run.tasks.push(task);save();await dialog.waitFor({state:'hidden'});
    }
    let detail;
    for(let i=0;i<45;i++){detail=await call(base+'/credential-recoveries/'+task.id);if(detail.summary.completed===2)break;await new Promise(resolve=>setTimeout(resolve,1000));}
    assert.equal(detail.summary.completed,2);
    if(task.claimed){await teacher.context.close();continue;}
    for(const target of run.targets)await page.getByRole('checkbox',{name:'领取'+target.username+'的新凭据',exact:true}).click();
    await page.getByRole('button',{name:'领取新凭据（2）',exact:true}).click();
    await page.getByRole('dialog',{name:'领取本次新凭据',exact:true}).waitFor();
    if(theme==='cel'){
      let committed=false;
      const matcher=url=>url.pathname===base+'/credentials';
      await page.route(matcher,async route=>{const response=await route.fetch();assert.equal(response.status(),200);committed=true;await route.abort('failed');});
      await page.getByRole('button',{name:'确认领取 2 人新凭据',exact:true}).click();
      await page.getByRole('dialog',{name:'领取本次新凭据',exact:true}).waitFor({state:'hidden'});assert(committed);
      await page.unroute(matcher);run.responseLostAfterCommit=true;
      await page.screenshot({path:artifacts+'/r12-recovery-cel-lost-response.png'});
    }else{
      const pending=page.waitForEvent('download');await page.getByRole('button',{name:'确认领取 2 人新凭据',exact:true}).click();
      const download=await pending;const dir=artifacts+'/r12-private';fs.mkdirSync(dir,{recursive:true,mode:0o700});await download.saveAs(dir+'/ui-recovered-credentials.xlsx');fs.chmodSync(dir+'/ui-recovered-credentials.xlsx',0o600);
      await page.getByRole('dialog',{name:'领取本次新凭据',exact:true}).waitFor({state:'hidden'});
      await page.screenshot({path:artifacts+'/r12-recovery-data-dense-claimed.png'});
    }
    const final=await call(base+'/credential-recoveries/'+task.id);assert(final.items.every(row=>row.credentialState==='claimed'));task.claimed=true;save();
    assert.equal((await call(base)).summary.created,10);await teacher.context.close();
  }
  const result={themes:['cel','data-dense'],recoveryTasks:run.tasks.length,targets:2,responseLostAfterCommit:run.responseLostAfterCommit,explicitReplacementForLostDelivery:true,realUiDownload:true,createdCountUnchanged:10};
  fs.writeFileSync(artifacts+'/r12-recovery-ui-results.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}catch(error){if(page&&!page.isClosed())await page.screenshot({path:artifacts+'/r12-recovery-ui-failure.png'});throw error;}finally{await browser.close();}})().catch(error=>{console.error(error.message.split('\n')[0]);process.exit(1);});
