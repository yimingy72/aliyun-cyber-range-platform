// UI02: real isolated reads plus explicitly labelled display fixtures; no account mutation.
const {chromium,origin,api,login,artifacts}=require('./check-r01-session.cjs');
const fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});const results=[];let page;try{
  const auditedBrowser={newContext:options=>browser.newContext({...options,timezoneId:'Asia/Shanghai'})};
  for(const theme of ['cel','data-dense']){
    const person=await login(auditedBrowser,'m02-admin',process.env.R01_ADMIN_PASSWORD,theme);page=person.page;
    const blocked=[];await page.route('**/*',route=>{const req=route.request(),url=new URL(req.url());
      if([new URL(origin).origin,new URL(api).origin].includes(url.origin)&&url.pathname.startsWith('/admin/')&&!['GET','HEAD','OPTIONS'].includes(req.method())){blocked.push({method:req.method(),path:url.pathname});return route.abort();}return route.continue();});
    for(const width of [1100,1600]){
      await page.setViewportSize({width,height:1000});await page.goto(origin+'/admin/workbench/accounts');
      const table=page.getByRole('table',{name:'平台用户列表',exact:true});await table.getByRole('checkbox').first().waitFor();
      const geometry=await table.evaluate(el=>{
        const body=el.closest('.admin-paginated-list-body'),r=body.getBoundingClientRect();
        const header=id=>{const e=el.querySelector(`thead [data-column-id="${id}"]`),b=e.getBoundingClientRect();return {x:b.x,y:b.y,width:b.width,right:b.right};};
        const actions=header('actions'),headers=Object.fromEntries(['name','lifecycle','classes','status'].map(id=>[id,header(id)]));
        return {body:{x:r.x,right:r.right,height:r.height,clientHeight:body.clientHeight,scrollHeight:body.scrollHeight},headers,actions,
          footerBottom:el.closest('.admin-paginated-list').querySelector('.admin-paginated-list-footer').getBoundingClientRect().bottom,
          pageOverflow:document.documentElement.scrollWidth>document.documentElement.clientWidth+1};});
      assert(!geometry.pageOverflow);assert(geometry.headers.name.width>=180,'Username must have readable width');
      for(const [name,g]of Object.entries(geometry.headers))assert(g.x>=geometry.body.x-1&&g.right<=geometry.actions.x+1,`${name} is obscured by fixed actions`);
      assert(geometry.footerBottom<=1001,'Pagination should be reachable without scrolling the entire page');
      const y=geometry.headers.name.y;await table.evaluate(el=>{el.closest('.admin-paginated-list-body').scrollTop=100000;});
      const headerY=await table.locator('thead').evaluate(el=>el.getBoundingClientRect().top);assert(Math.abs(headerY-y)<4,'Header must remain with the scrolling rows');
      await page.screenshot({path:artifacts+`/ui02-${theme}-${width}-scroll.png`});
      await table.evaluate(el=>{el.closest('.admin-paginated-list-body').scrollTop=0;});await page.screenshot({path:artifacts+`/ui02-${theme}-${width}-list.png`});
      assert.equal(await table.getByRole('columnheader',{name:'姓名',exact:true}).count(),0);
      assert.equal(await table.locator('thead [data-column-id="workspace"]').count(),1);
      await page.getByRole('combobox',{name:'筛选固定空间'}).click();await page.getByRole('option',{name:'教学训练账号',exact:true}).click();
      await page.waitForFunction(()=>!document.querySelector('thead [data-column-id="workspace"]'));
      assert.equal(await table.locator('thead [data-column-id="workspace"]').count(),0);
      results.push({theme,width,geometry,headerStayedVisible:true,spaceContextFilter:true});
    }
    // Use two actual row IDs but replace display fields in the browser only, to model cross-class duplicate names.
    const raw=await person.context.request.get(api+'/admin/identity/accounts?page=1&pageSize=100',{headers:{authorization:'Bearer '+person.session.token}});
    assert.equal(raw.status(),200);const payload=await raw.json();const rows=payload.items.filter(row=>row.accountLifecycle==='class_managed'&&row.learnerLogin).slice(0,2);assert.equal(rows.length,2);
    for(let i=0;i<2;i++){rows[i]=structuredClone(rows[i]);rows[i].learnerLogin.username='林同学';rows[i].displayName=i===0?'林同学':rows[i].loginUsername;rows[i].classes=rows[i].classes.map(c=>({...c,name:i===0?'网络安全一班':'网络安全二班'}));}
    const routeMatch=url=>url.origin===new URL(api).origin&&url.pathname==='/admin/identity/accounts';
    await page.route(routeMatch,route=>route.request().method()==='GET'?route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...payload,items:rows,total:2})}):route.abort());
    await page.goto(origin+'/admin/workbench/accounts');const table=page.getByRole('table',{name:'平台用户列表',exact:true});await table.getByRole('link',{name:'林同学',exact:true}).first().waitFor();
    assert.equal(await table.getByRole('link',{name:'林同学',exact:true}).count(),2);
    assert((await table.innerText()).includes('网络安全一班'));assert((await table.innerText()).includes('网络安全二班'));
    for(const checkbox of await table.getByRole('checkbox').all())await checkbox.check();
    await page.getByRole('button',{name:'批量停用',exact:true}).click();const dialog=page.getByRole('dialog');await dialog.waitFor();
    const targets=await dialog.locator('[aria-label="操作目标"]').allTextContents();assert.equal(targets.length,2);assert(targets[0].includes('网络安全一班'));assert(targets[1].includes('网络安全二班'));
    assert(targets.every(text=>text.includes('林同学')&&!text.includes('learner-')));await page.screenshot({path:artifacts+`/ui02-${theme}-same-name-confirm.png`});
    await dialog.getByRole('button',{name:'取消',exact:true}).click();assert.equal(blocked.length,0,'Audit must not attempt business writes');
    results.push({theme,displayFixture:true,duplicateNameRows:2,distinctClassTargets:true,noTechnicalLoginLeak:true,businessWrites:0});
    await person.context.close();
  }
  fs.writeFileSync(artifacts+'/ui02-browser-results.json',JSON.stringify({results},null,2));console.log(JSON.stringify({checks:results.length,businessWrites:0}));
}catch(error){const current=page??browser.contexts().at(-1)?.pages().at(-1);if(current&&!current.isClosed()){console.log('Failure route:',new URL(current.url()).pathname);await current.screenshot({path:artifacts+'/ui02-failure.png'});}throw error;}finally{await browser.close();}})().catch(error=>{console.error(error.message.split('\n').slice(0,12).join('\n').replace(/https?:[^\s]+/g,'[URL]'));process.exit(1)});
