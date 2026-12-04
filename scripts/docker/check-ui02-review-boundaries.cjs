const {chromium,origin,api,login,artifacts}=require('./check-r01-session.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs');
(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});const results=[];try{
  for(const theme of ['cel','data-dense']){
    const person=await login({newContext:options=>browser.newContext({...options,timezoneId:'Asia/Shanghai'})},'m02-admin',process.env.R01_ADMIN_PASSWORD,theme);
    const {page,context}=person;await page.setViewportSize({width:1100,height:1000});let writes=0;
    await page.route('**/*',route=>{const r=route.request(),u=new URL(r.url());if([new URL(origin).origin,new URL(api).origin].includes(u.origin)&&u.pathname.startsWith('/admin/')&&!['GET','HEAD','OPTIONS'].includes(r.method())){writes++;return route.abort();}return route.continue();});
    await page.goto(origin+'/admin/workbench/accounts');let table=page.getByRole('table',{name:'平台用户列表',exact:true});await table.getByRole('checkbox').first().waitFor();
    const filter=page.getByRole('combobox',{name:'筛选固定空间'});await filter.click();await page.getByRole('option',{name:'教学训练账号',exact:true}).click();
    await page.waitForFunction(()=>!document.querySelector('thead [data-column-id="workspace"]'));assert.equal((await filter.innerText()).trim(),'教学训练账号');
    await filter.click();await page.getByRole('option',{name:'所有空间',exact:true}).click();await page.locator('thead [data-column-id="workspace"]').waitFor();
    const response=await context.request.get(api+'/admin/identity/accounts?page=1&pageSize=20',{headers:{authorization:'Bearer '+person.session.token}});assert.equal(response.status(),200);const payload=await response.json();assert.equal(payload.items.length,20);
    const rows=structuredClone(payload.items),student=rows.find(row=>row.accountLifecycle==='class_managed'&&row.learnerLogin);assert(student);
    student.learnerLogin.username='兼任老师的林同学';student.displayName=student.learnerLogin.username;
    student.classes=[{id:'display-only-teaching-class',name:'任教班级',relation:'teacher'},...student.classes.map(row=>({...row,name:row.id===student.learnerLogin.classId?'当前学员班':row.name}))];
    student.assignments.push({status:'active',role:{id:'display-only-teacher',name:'老师',key:'teacher'}});
    const matcher=url=>url.origin===new URL(api).origin&&url.pathname==='/admin/identity/accounts';await page.route(matcher,route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...payload,items:rows,total:20})}));
    await page.goto(origin+'/admin/workbench/accounts');table=page.getByRole('table',{name:'平台用户列表',exact:true});const row=table.getByRole('row').filter({has:page.getByRole('link',{name:'兼任老师的林同学',exact:true})});await row.waitFor();
    assert.equal((await row.locator('[data-column-id="classes"]').innerText()).trim(),'当前学员班');assert.equal((await row.locator('[data-column-id="lifecycle"]').innerText()).trim(),'随班级管理');
    for(const checkbox of await table.getByRole('checkbox').all())await checkbox.check();await page.getByRole('button',{name:'批量停用',exact:true}).click();
    const dialog=page.getByRole('dialog');await dialog.waitFor();assert.equal(await dialog.locator('[aria-label="操作目标"]').count(),20);
    const target=dialog.locator('[aria-label="操作目标"]').filter({hasText:'兼任老师的林同学'});assert((await target.innerText()).includes('当前学员班'));assert(!(await target.innerText()).includes('任教班级'));
    for(const name of ['取消','确认执行']){const control=dialog.getByRole('button',{name,exact:true});const box=await control.boundingBox();assert(box&&box.y>=0&&box.y+box.height<=1000);}
    await dialog.locator('[aria-label="操作目标"]').last().scrollIntoViewIfNeeded();assert(await dialog.locator('[aria-label="操作目标"]').last().isVisible());
    await page.screenshot({path:artifacts+`/ui02-${theme}-long-confirm.png`});await dialog.getByRole('button',{name:'取消',exact:true}).click();assert.equal(writes,0);
    results.push({theme,clearedFilterRestoresSpace:true,combinedRoleRetainsLearnerClass:true,longListTargets:20,footerReachable:true,displayFixture:true,businessWrites:0});await context.close();
  }
  fs.writeFileSync(artifacts+'/ui02-review-results.json',JSON.stringify({results},null,2));console.log(JSON.stringify({checks:results.length,businessWrites:0}));
}finally{await browser.close();}})().catch(error=>{console.error(error.message.split('\n')[0]);process.exit(1)});
