const {chromium,origin,api,login,artifacts}=require('./check-r01-session.cjs');
const fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});try{
  const samples=JSON.parse(fs.readFileSync(artifacts+'/r12-private/recovery-login.json'));
  const state=JSON.parse(fs.readFileSync(artifacts+'/r12-batches.json'));
  const teacher=await login(browser,'m01-staff',process.env.R01_STAFF_PASSWORD,'cel');
  const batchResponse=await teacher.context.request.get(api+'/admin/teaching/imports/'+state.large.batchId+'?pageSize=500',{headers:{authorization:'Bearer '+teacher.session.token,'x-cloud-workspace-id':state.workspaceId}});
  assert.equal(batchResponse.status(),200);const batch=await batchResponse.json();
  for(const entry of samples)entry.userId=batch.items.find(row=>row.username===entry.username)?.userId;
  assert(samples.every(entry=>entry.userId));await teacher.context.close();
  for(const entry of samples){
    const context=await browser.newContext({viewport:{width:1100,height:900},locale:'zh-CN',timezoneId:'Asia/Shanghai'});
    const page=await context.newPage();await page.goto(origin+'/admin/login');
    await page.getByRole('tab',{name:'学员登录',exact:true}).click();await page.getByLabel('班级内用户名').fill(entry.username);
    await page.getByRole('button',{name:'查询所在班级',exact:true}).click();await page.getByRole('combobox',{name:'所在班级'}).click();
    await page.getByRole('option',{name:entry.className+' · '+entry.classCode,exact:true}).click();
    await page.getByRole('button',{name:'继续学员登录',exact:true}).click();await page.locator('#password').fill(entry.password);await page.locator('#kc-login').click();
    await page.waitForURL(url=>url.origin===origin&&url.pathname==='/admin/account');
    const session=await page.evaluate(()=>JSON.parse(localStorage.getItem('aliyun-cyber-range-admin-session')));assert.equal(session.profile.id,entry.userId);
    for(const path of ['/admin/teaching/classes','/admin/instances','/admin/identity/accounts']){
      const response=await context.request.get(api+path,{headers:{authorization:'Bearer '+session.token}});assert.equal(response.status(),403);
    }
    assert.equal(await page.locator('[aria-label="当前云账号工作空间"]').count(),0);await context.close();
  }
  const result={sampledRecoveredPasswords:samples.length,firstAndLastSubset:true,realClassLogin:true,stableIdentity:true,forbiddenRoutesPerLearner:3,noForcedPasswordChange:true};
  fs.writeFileSync(artifacts+'/r12-recovered-login-results.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}finally{await browser.close();}})().catch(error=>{console.error(error.message.split('\n')[0]);process.exit(1);});
