// Continue the original task, then explicitly recover expired deliveries. No secret enters output.
const {chromium, api, login, artifacts}=require('./check-r01-session.cjs');
const fs=require('node:fs'), assert=require('node:assert/strict'), crypto=require('node:crypto');
(async()=>{
  const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});
  try {
    const teacher=await login(browser,'m01-staff',process.env.R01_STAFF_PASSWORD,'cel');
    const stateFile=artifacts+'/r12-batches.json', state=JSON.parse(fs.readFileSync(stateFile));
    const save=()=>fs.writeFileSync(stateFile,JSON.stringify(state,null,2));
    const headers={authorization:'Bearer '+teacher.session.token,'x-cloud-workspace-id':state.workspaceId};
    const call=async(path,method='GET',data)=>{
      const response=await teacher.context.request.fetch(api+path,{method,headers,...(data?{data}:{}),timeout:60000});
      assert(response.ok(),`${method} ${path} returned ${response.status()}`);
      return response.json();
    };
    const base='/admin/teaching/imports/'+state.large.batchId;
    const original=await call(base+'?pageSize=500');
    assert.equal(original.summary.created,500);
    const identities=new Map(original.items.map(row=>[row.id,{userId:row.userId,operationId:row.operationId}]));
    await call(base+'/credential-recoveries/'+state.large.recoveryId+'/retry','POST',{});
    let detail;
    for(let i=0;i<35;i++){
      detail=await call(base+'/credential-recoveries/'+state.large.recoveryId+'?pageSize=500');
      if(detail.summary.completed===500)break;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    assert.equal(detail.summary.completed,500,'Original pending reset must finish before another recovery');
    console.log(JSON.stringify({originalRecoveryCompleted:500,originalRecoveryIdPreserved:true}));
    // Reuse this new plan on script restart; do not start another reset merely due to a lost response.
    if(!state.large.deliveryRecoveryInput){
      const candidates=await call(base+'/credential-recovery-candidates?mode=expired_unclaimed&pageSize=500');
      const eligible=candidates.items.filter(row=>row.eligible);
      assert(eligible.length>0,'Expected expired credentials from earlier observation');
      state.large.deliveryRecoveryInput={operationId:crypto.randomUUID(),mode:'expired_unclaimed',confirmPasswordReplacement:true,
        items:eligible.map(row=>({rowId:row.rowId,sourceOperationId:row.sourceOperationId,expectedCredentialVersion:row.expectedCredentialVersion,expectedIdentityVersion:row.expectedIdentityVersion}))};
      state.large.deliveryClaims=[]; save();
    }
    const input=state.large.deliveryRecoveryInput;
    const accepted=await call(base+'/credential-recoveries','POST',input);
    assert.equal(accepted.id,input.operationId);
    const start=Date.now(); let last=-1;
    for(let i=0;i<240;i++){
      detail=await call(base+'/credential-recoveries/'+input.operationId+'?pageSize=500');
      const batch=await call(base+'?pageSize=500');
      assert.equal(batch.summary.created,500);
      for(const row of batch.items)assert.deepEqual({userId:row.userId,operationId:row.operationId},identities.get(row.id));
      const available=batch.items.filter(row=>row.credentialAvailable).map(row=>row.deliveryOperationId||row.operationId);
      if(available.length){
        const download=await teacher.context.request.post(api+base+'/credentials',{headers,data:{operationIds:available},timeout:60000});
        assert.equal(download.status(),200,'Successful subset must be claimable independently');
        assert.equal(download.headers()['cache-control'],'no-store');
        const dir=artifacts+'/r12-private'; fs.mkdirSync(dir,{recursive:true,mode:0o700});
        const name='recovery-subset-'+state.large.deliveryClaims.length+'.xlsx';
        fs.writeFileSync(dir+'/'+name,await download.body(),{mode:0o600});
        state.large.deliveryClaims.push({name,operationIds:available});save();
        const duplicate=await teacher.context.request.post(api+base+'/credentials',{headers,data:{operationIds:available}});
        assert.equal(duplicate.status(),409);
      }
      if(detail.summary.completed!==last){console.log(JSON.stringify({completed:detail.summary.completed,claimed:state.large.deliveryClaims.reduce((n,x)=>n+x.operationIds.length,0),pending:detail.summary.pending,running:detail.summary.running}));last=detail.summary.completed;}
      if(detail.summary.completed===input.items.length)break;
      if(detail.status==='needs_attention')throw new Error('Recovery needs attention; inspect original task without creating replacements');
      await new Promise(resolve=>setTimeout(resolve,2000));
    }
    assert.equal(detail.summary.completed,input.items.length);
    const final=await call(base+'?pageSize=500'); assert.equal(final.summary.created,500);assert.equal(final.summary.credentialAvailable,0);
    const claimed=state.large.deliveryClaims.reduce((n,x)=>n+x.operationIds.length,0);
    assert.equal(claimed,500);
    const result={originalRecoveryCompleted:500,newRecoveryCompleted:input.items.length,claimed,successfulSubsetFiles:state.large.deliveryClaims.length,
      repeatedClaimRejected:true,stableUserAndCreationOperation:true,createdCountUnchanged:true,observationMs:Date.now()-start};
    fs.writeFileSync(artifacts+'/r12-recovery-resume-results.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
  }finally{await browser.close();}
})().catch(error=>{console.error(error.message.split('\n')[0]);process.exit(1);});
