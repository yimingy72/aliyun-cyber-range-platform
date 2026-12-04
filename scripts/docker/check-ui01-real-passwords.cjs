// Dedicated local Keycloak/DB verification. Passwords are kept only in private env/files and never logged.
const {chromium,api,login,artifacts}=require('./check-r01-session.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});try{
  const file=artifacts+'/ui01-state.json';const state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{nonce:crypto.randomBytes(3).toString('hex'),workspaceId:'m02-space-a'};
  const save=()=>fs.writeFileSync(file,JSON.stringify(state,null,2));save();
  const admin=await login(browser,'m02-admin',process.env.R01_ADMIN_PASSWORD,'cel'),teacher=await login(browser,'m01-staff',process.env.R01_STAFF_PASSWORD,'cel');
  const call=async(person,path,method='GET',data,accepted=[200,201])=>{
    const response=await person.context.request.fetch(api+path,{method,headers:{authorization:'Bearer '+person.session.token,'x-cloud-workspace-id':state.workspaceId},...(data?{data}:{}),timeout:60000});
    assert(accepted.includes(response.status()),`${method} ${path} returned ${response.status()}`);
    return {body:await response.json(),headers:response.headers(),status:response.status()};
  };
  const samePassword=(record,expected)=>{assert(record.password===expected,'Stored password must equal the value actually set');assert.equal(record.passwordMeaning,'platform_last_set');assert(record.passwordSetAt,'New successful values need a setting time');assert(record.expiresAt==null,'No delivery expiry is exposed');};
  const metadataSafe=body=>{const text=JSON.stringify(body);assert(!text.includes(process.env.UI01_INITIAL_PASSWORD));assert(!text.includes(process.env.UI01_RESET_PASSWORD));assert(!text.includes('savedEncryptedCredential'));};
  state.klass??={operationId:crypto.randomUUID(),name:'账号管理验收班'+state.nonce};save();
  if(!state.klass.id){const result=await call(teacher,'/admin/teaching/classes','POST',{operationId:state.klass.operationId,name:state.klass.name,expiresAt:'2030-12-31T10:00:00Z'});Object.assign(state.klass,{id:result.body.id,code:result.body.code});save();}
  state.single??={operationId:crypto.randomUUID(),username:'学员甲'+state.nonce};
  if(!state.single.expectedVersion)state.single.expectedVersion=(await call(teacher,'/admin/teaching/classes/'+state.klass.id+'?includeLearners=0')).body.lifecycleVersion;save();
  const single=await call(teacher,'/admin/teaching/classes/'+state.klass.id+'/learners/create','POST',{operationId:state.single.operationId,username:state.single.username,password:process.env.UI01_INITIAL_PASSWORD,expectedVersion:state.single.expectedVersion});assert.equal(single.body.state,'completed');state.single.userId=single.body.userId;save();metadataSafe(single.body);
  const singlePath='/admin/teaching/learner-operations/'+state.single.operationId+'/credential';
  for(let i=0;i<2;i++){const read=await call(teacher,singlePath,'POST');samePassword(read.body,process.env.UI01_INITIAL_PASSWORD);assert.equal(read.headers['cache-control'],'no-store');}
  samePassword((await call(teacher,'/admin/teaching/learners/'+state.single.userId+'/password-record','POST')).body,process.env.UI01_INITIAL_PASSWORD);
  const foreign=await call(admin,'/admin/teaching/learners/'+state.single.userId+'/password-record','POST',undefined,[403,409]);assert(!('password' in foreign.body));
  console.log('Single learner: repeated read and original-recipient boundary passed.');
  state.batch??={operationId:crypto.randomUUID(),names:['学员乙'+state.nonce,'学员丙'+state.nonce]};save();
  const csv='用户名,初始密码\r\n'+state.batch.names[0]+','+process.env.UI01_INITIAL_PASSWORD+'\r\n'+state.batch.names[1]+',\r\n';
  const inputFile={filename:'ui01-students.csv',contentBase64:Buffer.from(csv).toString('base64')};
  if(!state.batch.accepted){
    const preview=await call(teacher,'/admin/teaching/classes/'+state.klass.id+'/imports/preview','POST',inputFile);assert.equal(preview.body.summary.create,2);metadataSafe(preview.body);
    state.batch.expectedVersion=(await call(teacher,'/admin/teaching/classes/'+state.klass.id+'?includeLearners=0')).body.lifecycleVersion;save();
    const accepted=await call(teacher,'/admin/teaching/classes/'+state.klass.id+'/imports','POST',{operationId:state.batch.operationId,expectedVersion:state.batch.expectedVersion,...inputFile,createLineNumbers:[2,3],skipLineNumbers:[]},[202]);state.batch.accepted=true;save();assert.equal(accepted.body.id,state.batch.operationId);
  }
  const batchPath='/admin/teaching/imports/'+state.batch.operationId;let detail;
  for(let i=0;i<60;i++){detail=(await call(teacher,batchPath)).body;if(detail.summary.created===2)break;await new Promise(resolve=>setTimeout(resolve,1000));}
  assert.equal(detail.summary.created,2);metadataSafe(detail);state.batch.rows=detail.items.map(row=>({id:row.id,userId:row.userId,operationId:row.deliveryOperationId||row.operationId,username:row.username}));save();
  const selection={operationIds:state.batch.rows.map(row=>row.operationId)};
  const first=(await call(teacher,batchPath+'/password-records','POST',selection)).body.items;
  const second=(await call(teacher,batchPath+'/password-records','POST',selection)).body.items;
  assert.equal(first.length,2);for(const row of first){const again=second.find(x=>x.operationId===row.operationId);assert(again&&again.password===row.password,'Repeated batch reads retain the successful value');}
  samePassword(first.find(row=>row.username===state.batch.names[0]),process.env.UI01_INITIAL_PASSWORD);assert(first.find(row=>row.username===state.batch.names[1]).password!==process.env.UI01_INITIAL_PASSWORD,'Blank input must generate an independent value');
  const privateDir=artifacts+'/ui01-private';fs.mkdirSync(privateDir,{recursive:true,mode:0o700});fs.writeFileSync(privateDir+'/import-passwords.json',JSON.stringify(first),{mode:0o600});
  for(let i=0;i<2;i++){const response=await teacher.context.request.post(api+batchPath+'/credentials',{headers:{authorization:'Bearer '+teacher.session.token,'x-cloud-workspace-id':state.workspaceId},data:selection});assert.equal(response.status(),200);assert.equal(response.headers()['cache-control'],'no-store');fs.writeFileSync(privateDir+`/passwords-${i}.xlsx`,await response.body(),{mode:0o600});}
  const after=(await call(teacher,batchPath)).body;assert.equal(after.summary.created,2);assert(after.items.every(row=>row.credentialAvailable));metadataSafe(after);
  const plain=await teacher.context.request.get(api+batchPath+'/result',{headers:{authorization:'Bearer '+teacher.session.token,'x-cloud-workspace-id':state.workspaceId}});assert.equal(plain.status(),200);const report=await plain.text();assert(first.every(row=>!report.includes(row.password)));
  console.log('Import: two accounts, repeated JSON/XLSX reads, normal report without passwords passed.');
  state.single.resetOperationId??=crypto.randomUUID();if(!state.single.resetVersion)state.single.resetVersion=(await call(teacher,'/admin/teaching/learners/'+state.single.userId+'/account-actions')).body.identityVersion;save();
  const reset=await call(teacher,'/admin/teaching/learners/'+state.single.userId+'/reset-password','POST',{operationId:state.single.resetOperationId,expectedVersion:state.single.resetVersion,password:process.env.UI01_RESET_PASSWORD});assert.equal(reset.body.state,'completed');
  for(let i=0;i<2;i++)samePassword((await call(teacher,'/admin/teaching/learners/'+state.single.userId+'/password-record','POST')).body,process.env.UI01_RESET_PASSWORD);
  const old=await call(teacher,singlePath,'POST',undefined,[409]);assert.equal(old.body.code,'PASSWORD_RECORD_UNAVAILABLE');assert(!('password'in old.body));
  state.staff??={operationId:crypto.randomUUID(),username:'ui01-author-'+state.nonce};save();
  if(!state.staff.userId){const created=await call(admin,'/admin/identity/accounts','POST',{operationId:state.staff.operationId,username:state.staff.username,displayName:'验收制作者',password:process.env.UI01_INITIAL_PASSWORD,cloudWorkspaceId:state.workspaceId,roles:[{roleKey:'range_author',scopeType:'workspace',scopeId:state.workspaceId}]});assert.equal(created.body.state,'completed');state.staff.userId=created.body.userId;save();}
  for(let i=0;i<2;i++)samePassword((await call(admin,'/admin/identity/accounts/'+state.staff.userId+'/password-record','POST')).body,process.env.UI01_INITIAL_PASSWORD);
  metadataSafe((await call(admin,'/admin/identity/accounts/'+state.staff.userId)).body);
  const cancelled=await teacher.context.request.post(api+batchPath+'/credential-recoveries',{headers:{authorization:'Bearer '+teacher.session.token,'x-cloud-workspace-id':state.workspaceId},data:{}});assert([404,410].includes(cancelled.status()),'Cancelled recovery creation route must not accept new requests');
  const results={newLearners:3,newStaff:1,repeatedSingleAndBatchReads:true,repeatedDownloads:true,resetKeepsIdentity:true,olderValueRejected:true,normalMetadataNoSecret:true,originalRecipientProtected:true,cancelledRecoveryNotWritable:true,realDedicatedKeycloak:true};
  fs.writeFileSync(artifacts+'/ui01-real-api-results.json',JSON.stringify(results,null,2));console.log(JSON.stringify(results));save();
}finally{await browser.close();}})().catch(error=>{console.error(error.message.split('\n')[0]);process.exit(1)});
