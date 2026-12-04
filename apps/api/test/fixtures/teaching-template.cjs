const { randomUUID } = require('node:crypto');
const { compileTemplateTopology } = require('@aliyun-cyber-range/scenario-runtime/compiled');

// Catalog-only fixture. A running instance or provisioning job is never created.
async function seedTeachingTemplate(db, { workspaceId, ownerUserId, assetId, hiddenAssetId = assetId, name = '普通系统互联练习' }) {
  const templateId = randomUUID(), versionId = randomUUID();
  return db.$transaction(async tx => {
    const assets = await tx.platformImageAsset.findMany({ where: { id: { in: [assetId, hiddenAssetId] }, cloudWorkspaceId: workspaceId } });
    const byId = new Map(assets.map(a => [a.id,a]));
    const first = byId.get(assetId), second = byId.get(hiddenAssetId);
    if (!first || !second) throw new Error('Fixture images must be in the selected workspace');
    const ctx = await tx.cloudAccountContext.findFirstOrThrow({ where: { cloudWorkspaceId:workspaceId,provider:first.provider,regionId:first.regionId,accountUid:first.accountUid,status:'ready' } });
    const metadata={ name,slug:'training-'+templateId,version:'v1',cloudProvider:first.provider,iacType:'opentofu',
      modulePathOrRef:`infra/opentofu/modules/${first.provider==='alibaba_cloud'?'alicloud':'tencentcloud'}-enterprise-range`,
      primaryVpcCidr:'10.33.0.0/16',defaultRegion:ctx.regionId,defaultZoneId:ctx.zoneId };
    const hosts=[['desktop','学员桌面',first,'10.33.1.10'],['archive','内部资料库',second,'10.33.1.11']].map(([id,label,asset,ip])=>({id,label,
      kind:'ecs',zoneKey:'ordinary',role:id==='desktop'?'entry':'internal',privateIp:ip,exposePublic:false,image:'普通操作系统',imageId:asset.imageId,
      platformImageAssetId:asset.id,imageStrategy:{mode:'fixed',imageId:asset.imageId},instanceTypeStrategy:{mode:'auto'},
      nics:[{id:'nic-'+id,switchId:'switch',privateIp:ip,secondaryIps:[],securityGroupRules:[]}],networkInterfaces:[],dnatMappings:[],portGroups:[],initScript:''}));
    const topologyGraph={ schemaVersion:'2.0.0',nodes:[{id:'router',kind:'router',label:'路由器',routeRole:'vpc',egressType:'none',bindEip:false},
      {id:'switch',kind:'switch',label:'内部网络',zoneKey:'ordinary',cidr:'10.33.1.0/24',purpose:'public-entry',aclRules:[],nat:{snatEnabled:false,dnatMappings:[]}},...hosts],
      edges:[['router','switch'],['switch','desktop'],['switch','archive']].map(([fromNodeId,toNodeId])=>({id:fromNodeId+toNodeId,fromNodeId,toNodeId,relationType:'manual'})) };
    const data=JSON.parse(JSON.stringify(compileTemplateTopology(topologyGraph,metadata)));
    const model={cloudWorkspaceId:workspaceId,version:'v1',modulePathOrRef:metadata.modulePathOrRef,variableSchema:{},outputSchema:{},...data};
    await tx.rangeTemplate.create({data:{...model,id:templateId,name,slug:metadata.slug,cloudProvider:first.provider,createdBy:ownerUserId,ownerUserId,visibility:'platform'}});
    await tx.rangeTemplateVersion.create({data:{...model,id:versionId,templateId,status:'published'}});
    await tx.rangeTemplate.update({where:{id:templateId},data:{currentPublishedVersionId:versionId}});
    return {templateId,versionId,name};
  });
}
module.exports={seedTeachingTemplate};
