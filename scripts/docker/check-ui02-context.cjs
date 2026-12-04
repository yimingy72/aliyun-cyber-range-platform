const {chromium,origin,api,login,artifacts}=require('./check-r01-session.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs');
(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});const results=[];try{
  for(const theme of ['cel','data-dense']){
    const person=await login({newContext:options=>browser.newContext({...options,timezoneId:'Asia/Shanghai'})},'m02-admin',process.env.R01_ADMIN_PASSWORD,theme);
    const {page,context}=person;await page.setViewportSize({width:1100,height:1000});let writes=0;
    await page.route('**/*',route=>{const r=route.request(),u=new URL(r.url());if([new URL(origin).origin,new URL(api).origin].includes(u.origin)&&u.pathname.startsWith('/admin/')&&!['GET','HEAD','OPTIONS'].includes(r.method())){writes++;return route.abort();}return route.continue();});
    await page.goto(origin+'/admin/workbench/accounts');let table=page.getByRole('table',{name:'平台用户列表',exact:true});await table.getByRole('checkbox').first().waitFor();
    await table.evaluate(el=>el.closest('.admin-paginated-list-body').scrollLeft=100000);
    const visible=await table.evaluate(el=>{const r=el.closest('.admin-paginated-list-body').getBoundingClientRect(),s=el.querySelector('thead [data-column-id="workspace"]').getBoundingClientRect(),a=el.querySelector('thead [data-column-id="actions"]').getBoundingClientRect();return {left:s.left,right:s.right,viewportLeft:r.left,actionLeft:a.left};});
    assert(visible.left>=visible.viewportLeft-1&&visible.right<=visible.actionLeft+1);
    assert.equal((await table.locator('tbody [data-column-id="workspace"]').first().innerText()).trim(),'教学训练账号');
    await page.screenshot({path:artifacts+`/ui02-${theme}-workspace-scroll.png`});
    await page.goto(origin+'/admin/workbench/accounts?search=r12-peer');table=page.getByRole('table',{name:'平台用户列表',exact:true});const link=table.getByRole('link',{name:/r12-peer/});await link.waitFor();
    assert((await table.innerText()).includes('李老师'));assert((await table.innerText()).includes('管理班级'));
    await link.click();await page.getByRole('button',{name:'返回用户列表',exact:true}).waitFor();
    await page.getByText('创建时间',{exact:true}).waitFor();assert((await page.locator('body').innerText()).includes('李老师'));
    await page.screenshot({path:artifacts+`/ui02-${theme}-staff-detail.png`});
    await page.getByRole('button',{name:'返回用户列表',exact:true}).click();await page.getByRole('table',{name:'平台用户列表',exact:true}).waitFor();
    assert.equal(await page.getByRole('searchbox',{name:'搜索平台用户',exact:true}).inputValue(),'r12-peer');assert.equal(writes,0);
    results.push({theme,spaceReadableAfterHorizontalScroll:true,differentStaffNamePreserved:true,createdTimeInDetail:true,filteredReturn:true,businessWrites:0});await context.close();
  }
  fs.writeFileSync(artifacts+'/ui02-context-results.json',JSON.stringify({results},null,2));console.log(JSON.stringify({checks:results.length,businessWrites:0}));
}finally{await browser.close();}})().catch(error=>{console.error(error.message.split('\n')[0]);process.exit(1)});
