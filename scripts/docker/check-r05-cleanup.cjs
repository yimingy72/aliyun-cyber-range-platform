// Disable only the two R0.5-created fixture identities; retain resources and history.
const {chromium,api,login,artifacts}=require('./check-r01-session.cjs');
const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto');
(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});try{
 const state=JSON.parse(fs.readFileSync(artifacts+'/r05-actors.json'));
 const admin=await login(browser,'m02-admin',process.env.R01_ADMIN_PASSWORD,'cel');
 const call=async(path,method='GET',data)=>{const r=await admin.context.request.fetch(api+path,{method,headers:{authorization:'Bearer '+admin.session.token,...(data?{'content-type':'application/json'}:{})},...(data?{data}:{})});return {status:r.status(),body:await r.json()};};
 const results=[];
 for(const name of ['author','combined']){const actor=state[name];assert(actor.id&&actor.id!==state.adminId&&actor.id!==state.teacherId);
 const before=await call('/admin/identity/accounts/'+actor.id);assert.equal(before.status,200);assert.equal(before.body.loginUsername,actor.username);
 const stopped=await call('/admin/identity/accounts/'+actor.id+'/status','POST',{operationId:crypto.randomUUID(),status:'disabled'});assert.equal(stopped.status,201);assert.equal(stopped.body.state,'completed');
 const after=await call('/admin/identity/accounts/'+actor.id);assert.equal(after.body.status,'disabled');results.push({id:actor.id,disabled:true});}
 fs.writeFileSync(artifacts+'/r05-cleanup.json',JSON.stringify({createdPersonas:results,sharedAdminTeacherUntouched:true},null,2));console.log(JSON.stringify({disabled:results.length,sharedAdminTeacherUntouched:true}));
}finally{await browser.close();}})().catch(error=>{console.error(error.message);process.exit(1)});
