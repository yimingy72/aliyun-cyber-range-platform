// Real isolated teaching identity flow. Credentials remain in memory, never in evidence.
const {chromium,origin,api,login,artifacts}=require('./check-r01-session.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
(async()=>{
 const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});
 const checks=[],errors=[],createdUsers=[],createdClasses=[];let admin,teacher,page;
 const stamp=Date.now().toString(36),className='R03 共管班 '+stamp,alias='林同学'+stamp;
 const password='R03-'+crypto.randomBytes(16).toString('hex')+'!';
 const ok=(label,value)=>{assert(value,label);checks.push(label)};
 const call=async(session,path,method='GET',body,workspace)=>{const r=await admin.context.request.fetch(api+path,{method,headers:{authorization:'Bearer '+session.token,...(workspace?{'x-cloud-workspace-id':workspace}:{}),...(body?{'content-type':'application/json'}:{})},...(body?{data:body}:{})});return {status:r.status(),data:await r.json()}};
 try {
  admin=await login(browser,'m02-admin',process.env.R01_ADMIN_PASSWORD,'cel');
  teacher=await login(browser,'m01-staff',process.env.R01_STAFF_PASSWORD,'cel');page=teacher.page;page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message));
  const space=teacher.session.profile.cloudWorkspaceId;ok('teacher has fixed workspace',Boolean(space));
  const peerName='r03-peer-'+stamp;
  const peer=await call(admin.session,'/admin/identity/accounts','POST',{operationId:crypto.randomUUID(),username:peerName,displayName:'R03 协作老师 '+stamp,password,cloudWorkspaceId:space,roles:[{roleKey:'teacher',scopeType:'workspace',scopeId:space}]});
  ok('co-teacher identity provisioned',peer.status===201&&peer.data.state==='completed');createdUsers.push(peer.data.userId);
  await page.goto(origin+'/admin/teaching/classes?search=R03');await page.getByRole('button',{name:'创建班级',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'创建班级'});await dialog.getByLabel('班级名称',{exact:true}).fill(className);await dialog.getByLabel('班级到期时间',{exact:true}).fill('2030-12-31 18:00');await dialog.getByLabel('班级名称',{exact:true}).click();
  const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/admin/teaching/classes')),dialog.getByRole('button',{name:'创建班级',exact:true}).click()]);
  const target=await response.json();ok('teacher creates actual class',response.status()===201);createdClasses.push(target.id);
  await page.waitForURL(u=>u.pathname==='/admin/teaching/classes/'+target.id);ok('creation opens stable class detail',true);
  await page.getByRole('tab',{name:'老师与资料',exact:true}).click();await page.getByRole('combobox',{name:'共管老师',exact:true}).fill(peerName);await page.getByRole('option',{name:'R03 协作老师 '+stamp+'（'+peerName+'）',exact:true}).click();await page.getByRole('button',{name:'绑定老师',exact:true}).click();
  await page.getByRole('row').filter({has:page.getByText('R03 协作老师 '+stamp,{exact:true})}).waitFor();
  const peerLogin=await login(browser,peerName,password,'data-dense');const peerClasses=await call(peerLogin.session,'/admin/teaching/classes');ok('bound peer sees class not created by them',peerClasses.data.some(c=>c.id===target.id));
  ok('teacher cannot manage global accounts',(await call(peerLogin.session,'/admin/identity/accounts')).status===403);
  await page.getByRole('tab',{name:'学员',exact:true}).click();await page.getByRole('button',{name:'创建学员',exact:true}).click();
  const learnerDialog=page.getByRole('dialog',{name:'创建学员账号'});ok('student form has no name number email split',await learnerDialog.locator('input').count()===2);
  await learnerDialog.getByLabel('新学员用户名',{exact:true}).fill(alias);await learnerDialog.getByLabel('新学员初始密码',{exact:true}).fill(password);
  const [lr]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/learners/create')),learnerDialog.getByRole('button',{name:'创建学员',exact:true}).click()]);const learner=await lr.json();ok('Chinese learner identity created in bound class',lr.status()===201&&learner.state==='completed'&&learner.classId===target.id);createdUsers.push(learner.userId);
  await learnerDialog.getByRole('button',{name:'领取初始凭据'}).click();await learnerDialog.getByRole('heading',{name:'请妥善交付，关闭后不再展示'}).waitFor();ok('credential not available twice',(await call(teacher.session,'/admin/teaching/learner-operations/'+learner.id+'/credential','POST')).status===409);await learnerDialog.getByRole('button',{name:'关闭',exact:true}).click();
  await page.locator('[aria-label="班级概况"]').filter({hasText:'学员 1 人'}).waitFor();ok('embedded class summary refreshes after learner creation',true);
  await page.getByRole('link',{name:alias,exact:true}).click();await page.waitForURL(u=>u.pathname==='/admin/teaching/learners/'+learner.userId);await page.getByRole('heading',{name:alias,exact:true}).waitFor();ok('learner has independently linked detail',true);
  const detail=await call(teacher.session,'/admin/teaching/learners/'+learner.userId);ok('display name defaults to same single username',detail.data.displayName===alias);
  const second=await call(teacher.session,'/admin/teaching/classes','POST',{name:className+' 第二班',expiresAt:'2030-12-31T10:00:00.000Z',operationId:crypto.randomUUID()});ok('second class created',second.status===201);createdClasses.push(second.data.id);
  const secondLearner=await call(teacher.session,'/admin/teaching/classes/'+second.data.id+'/learners/create','POST',{operationId:crypto.randomUUID(),username:alias,password,expectedVersion:second.data.lifecycleVersion});ok('same username allowed in distinct class',secondLearner.status===201&&secondLearner.data.state==='completed'&&secondLearner.data.userId!==learner.userId);createdUsers.push(secondLearner.data.userId);
  const learnerContext=await browser.newContext({viewport:{width:1600,height:1000},locale:'zh-CN'}),lp=await learnerContext.newPage();await lp.goto(origin+'/admin/login');await lp.getByRole('tab',{name:'学员登录'}).click();await lp.getByLabel('班级内用户名').fill(alias);await lp.getByRole('button',{name:'查询所在班级'}).click();await lp.getByRole('combobox',{name:'所在班级'}).click();ok('same-name login lists class choices',(await lp.getByRole('option').count())===2);await lp.getByRole('option',{name:target.name+' · '+target.code,exact:true}).click();await lp.getByRole('button',{name:'继续学员登录'}).click();await lp.locator('#password').fill(password);await lp.locator('#kc-login').click();await lp.waitForURL(u=>u.origin===origin&&u.pathname==='/admin/account');
  const ls=await lp.evaluate(()=>JSON.parse(localStorage.getItem('aliyun-cyber-range-admin-session')));ok('class login resolves correct stable learner id without forced password reset',ls.profile.id===learner.userId);ok('learner denied teaching',(await call(ls,'/admin/teaching/classes')).status===403);ok('learner denied range',(await call(ls,'/admin/instances')).status===403);ok('learner denied global accounts',(await call(ls,'/admin/identity/accounts')).status===403);
  ok('teacher has no cloud switcher',await page.locator('[aria-label="当前云账号工作空间"]').count()===0);
  fs.writeFileSync(artifacts+'/r03-flow-state.json',JSON.stringify({classId:target.id,className,learnerId:learner.userId,alias,peerId:peer.data.userId,secondClassId:second.data.id},null,2));
  ok('no browser page errors',!errors.length);fs.writeFileSync(artifacts+'/r03-browser-results.json',JSON.stringify({checks,errors},null,2));console.log(JSON.stringify({checks:checks.length,errors}));
 } catch(e) { if(page){console.error('At '+new URL(page.url()).pathname);await page.screenshot({path:artifacts+'/r03-failure.png',mask:[page.locator('[aria-label="一次性学员凭据"]')]});} throw e;
 } finally {
  if(admin){const prior=await call(admin.session,'/admin/identity/accounts?search=r03-peer-&page=1&pageSize=100');for(const u of prior.data.items??[])if(u.loginUsername?.startsWith('r03-peer-')&&u.status==='active'&&!createdUsers.includes(u.id))createdUsers.push(u.id);const cleanup=[];for(const id of createdUsers){const r=await call(admin.session,'/admin/identity/accounts/'+id+'/status','POST',{operationId:crypto.randomUUID(),status:'disabled'});const v=await call(admin.session,'/admin/identity/accounts/'+id);cleanup.push({id,accepted:r.status===201,disabled:v.data.status==='disabled'});}fs.writeFileSync(artifacts+'/r03-cleanup.json',JSON.stringify(cleanup,null,2));assert(cleanup.every(x=>x.accepted&&x.disabled),'Isolated generated account cleanup failed');}
  await browser.close();
 }
})().catch(e=>{console.error(e.stack);process.exit(1)});
