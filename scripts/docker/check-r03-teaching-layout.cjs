// Actual isolated views; each theme receives an independent context.
const {chromium,origin,login,artifacts}=require('./check-r01-session.cjs');const fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{const b=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});try{
 const teacher=await login(b,'m01-staff',process.env.R01_STAFF_PASSWORD,'cel');const admin=await login(b,'m02-admin',process.env.R01_ADMIN_PASSWORD,'cel');
 const state=JSON.parse(fs.readFileSync(artifacts+'/r03-flow-state.json')),reports=[],errors=[];
 for(const theme of ['cel','data-dense']){
  const context=await b.newContext({viewport:{width:1600,height:1000},locale:'zh-CN'});await context.addInitScript(({session,theme})=>{localStorage.setItem('aliyun-cyber-range-admin-session',JSON.stringify(session));localStorage.setItem('range-platform-theme',theme);},{session:teacher.session,theme});const p=await context.newPage();p.on('pageerror',e=>errors.push(e.message));
  async function shot(label,width){await p.evaluate(()=>document.fonts.ready);await p.waitForFunction(()=>[...document.querySelectorAll('[role=dialog]')].every(el=>Number(getComputedStyle(el).opacity)>=0.99));assert.equal(await p.locator('html').getAttribute('data-platform-theme'),theme);const overflow=await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2);assert(!overflow,label+' outer overflow');await p.screenshot({animations:'disabled',path:artifacts+'/render-'+theme+'-'+width+'-'+label+'.png'});reports.push({role:'teacher',theme,width,label,overflow});}
  for(const width of [1100,1600]){
   await p.setViewportSize({width,height:1000});
   for(const [label,path,ready] of [['classes','/admin/teaching/classes?search=R03','班级管理'],['class-detail','/admin/teaching/classes/'+state.classId+'?tab=teachers',state.className],['learners','/admin/teaching/learners?classId='+state.classId,'学员管理'],['learner-detail','/admin/teaching/learners/'+state.learnerId,state.alias]]){
    await p.goto(origin+path);await p.getByRole('heading',{name:ready==='学员管理'?/^学员(?:管理)?$/:ready,exact:true}).waitFor();await p.waitForTimeout(250);await shot(label,width);
   }
   await p.goto(origin+'/admin/teaching/classes');await p.getByRole('button',{name:'创建班级',exact:true}).click();await p.getByRole('dialog',{name:'创建班级'}).waitFor();await p.getByRole('button',{name:'选择班级到期时间',exact:true}).click();await shot('create-class-calendar',width);await p.keyboard.press('Escape');await p.getByRole('button',{name:'取消',exact:true}).click();
   await p.goto(origin+'/admin/teaching/learners?classId='+state.classId);await p.getByRole('button',{name:'创建学员',exact:true}).click();await p.getByRole('dialog',{name:'创建学员账号'}).waitFor();await shot('create-learner',width);await p.getByRole('button',{name:'取消',exact:true}).click();
  }await context.close();
  const ac=await b.newContext({viewport:{width:1600,height:1000}});await ac.addInitScript(({session,theme})=>{localStorage.setItem('aliyun-cyber-range-admin-session',JSON.stringify(session));localStorage.setItem('range-platform-theme',theme);},{session:admin.session,theme});const ap=await ac.newPage();for(const width of [1100,1600]){await ap.setViewportSize({width,height:1000});await ap.goto(origin+'/admin/teaching/classes?search=R03');await ap.getByRole('heading',{name:'班级管理'}).waitFor();await ap.waitForTimeout(250);assert.equal(await ap.locator('html').getAttribute('data-platform-theme'),theme);assert(await ap.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));await ap.screenshot({animations:'disabled',path:artifacts+'/render-'+theme+'-'+width+'-admin-classes.png'});reports.push({role:'platform_admin',theme,width,label:'classes',overflow:false});}await ac.close();
 }
 assert.deepEqual(errors,[]);fs.writeFileSync(artifacts+'/render-results.json',JSON.stringify({reports,errors},null,2));console.log(JSON.stringify({renders:reports.length,errors}));
 }finally{await b.close()}})().catch(e=>{console.error(e.stack);process.exit(1)});
