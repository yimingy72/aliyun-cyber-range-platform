const {chromium,origin,login,artifacts}=require('./check-r01-session.cjs');const fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});const results=[];let currentPage;try{
  const state=JSON.parse(fs.readFileSync(artifacts+'/ui01-state.json'));
  for(const theme of ['cel','data-dense']){
    const person=await login({newContext:options=>browser.newContext({...options,timezoneId:'Asia/Shanghai'})},'m01-staff',process.env.R01_STAFF_PASSWORD,theme);const {page,context}=person;currentPage=page;
    for(const width of [1100,1600]){
      await page.setViewportSize({width,height:1000});await page.goto(origin+'/admin/teaching/learners/'+state.uiCreated[theme].userId);await page.getByRole('button',{name:'账号操作记录',exact:true}).click();
      const history=page.getByRole('dialog',{name:'学员账号操作记录',exact:true});await history.waitFor();await history.getByRole('button',{name:'查看记录',exact:true}).first().click();
      const dialog=page.getByRole('dialog',{name:'创建学员账号',exact:true});await dialog.waitFor();await dialog.getByLabel(state.uiCreated[theme].username+'的平台最近设置的密码').waitFor();
      assert.equal(await dialog.getByRole('button',{name:'刷新开通状态',exact:true}).count(),0);assert.equal(await dialog.locator('details[open]').count(),0);assert(!(await dialog.locator('section[aria-label="账号密码"]').innerText()).includes(state.klass.code));
      const close=await dialog.getByRole('button',{name:'关闭',exact:true}).boundingBox();assert(close&&close.y+close.height<=1000);
      await page.screenshot({path:artifacts+`/ui01-final-${theme}-${width}-created.png`,mask:[page.locator('input[aria-label$="的平台最近设置的密码"]')],maskColor:'#d1d5db'});await dialog.getByRole('button',{name:'关闭',exact:true}).click();
      await page.goto(origin+'/admin/teaching/imports/'+state.batch.operationId);for(const line of [2,3])await page.getByRole('checkbox',{name:`选择第 ${line} 行账号密码`,exact:true}).check();await page.getByRole('button',{name:'查看账号密码（2）',exact:true}).click();
      const region=page.locator('section[aria-label="账号密码"]');await region.locator('input').first().waitFor();assert(!(await region.innerText()).includes(state.klass.code));
      const table=page.getByRole('table',{name:'导入逐行结果',exact:true});assert(!(await table.innerText()).includes('学员账号已创建。'));assert(!(await table.innerText()).includes('设置于'));
      const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>document.documentElement.clientWidth+1);assert(!overflow);
      await page.screenshot({path:artifacts+`/ui01-final-${theme}-${width}-import.png`,mask:[region.locator('input')],maskColor:'#d1d5db'});
      await page.getByRole('button',{name:'关闭密码',exact:true}).click();assert.equal(await page.locator('input[aria-label$="的平台最近设置的密码"]').count(),0);
      results.push({theme,width,completedIdCollapsed:true,noCompletedRefresh:true,noRepeatedClassCode:true,noRepeatedSuccessText:true,passwordClearedOnClose:true,dialogFooterReachable:true});
    }
    await context.close();
  }
  fs.writeFileSync(artifacts+'/ui01-final-layout-results.json',JSON.stringify({results,screenshotsMasked:true,businessWrites:0},null,2));console.log(JSON.stringify({views:results.length,businessWrites:0}));
}catch(error){const page=currentPage??browser.contexts().at(-1)?.pages().at(-1);if(page){console.log('Failure route',new URL(page.url()).pathname);await page.screenshot({path:artifacts+'/ui01-layout-failure.png',mask:[page.locator('input')]});}throw error;}finally{await browser.close();}})().catch(error=>{console.error(error.message.split('\n').slice(0,14).join('\n').replace(/https?:[^\s]+/g,'[URL]'));process.exit(1)});
