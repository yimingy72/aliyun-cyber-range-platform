// Read-only visual regression against an isolated web container. Every API request is mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright-core');
const fixture = require('./check-sticky-table-headers.cjs');
const { base, artifacts, profile, indexes, images, cloudSnapshot } = fixture;
let provider = 'alibaba_cloud';
const snapshots = indexes.map(i => ({ ...cloudSnapshot, id: `ui-snapshot-${i}`, imageId: `m-ui-${i}`, sourceImageName: `布局测试云镜像-${i}` }));
function payload(url) {
  const path = url.pathname.replace(/^\/api/, '');
  if (provider === 'tencent_cloud') {
    const context = { ...fixture.cloud, provider, regionId: 'ap-beijing', zoneId: 'ap-beijing-3' };
    const workspace = { ...fixture.workspace, provider, contexts: [context] };
    if (path === '/admin/cloud-workspaces/current') return workspace;
    if (path === '/admin/cloud-workspaces') return [workspace];
    if (path === '/admin/cloud-contexts') return [context];
    if (path === '/admin/platform-images') return { items: images.map(image => ({ ...image, provider })) };
    if (path.startsWith('/admin/tencent-cloud/contexts/')) return { provider, cloudAccountContextId: context.id, accountUid: workspace.accountUid, regionId: context.regionId, zoneId: context.zoneId, scope: url.searchParams.get('scope'), offset: Number(url.searchParams.get('offset')), limit: Number(url.searchParams.get('limit')), items: snapshots.map(s => ({ imageId: s.imageId, displayName: s.sourceImageName, platform: s.platform, isAvailable: true, status: 'NORMAL' })), totalCount: snapshots.length };
  }
  if (path === '/admin/billing/workspace-members') return [{id:profile.id,username:profile.username,role:'admin',status:'active'}];
  if (path === '/admin/instances') {
    const rows = fixture.payload(url);
    if (url.searchParams.get('view') === 'history') rows.standaloneInstances = rows.standaloneInstances.map(row => ({ ...row, status: 'destroyed' }));
    return rows;
  }
  if (path === '/admin/platform-container-images') return { items: [] };
  if (path === '/admin/image-catalog/mogong') return { capturedAt: '2026-11-05T00:00:00Z', total: indexes.length, containersCollectable: true, syncAllowed: true,
    items: indexes.map(i => ({ id: i + 1, name: `布局墨攻镜像-${i}`, type: 'vm', imageId: `m-ui-${i}`, active: true, status: 'successful', creator: profile.username })) };
  if (path === '/admin/image-catalog/acr') return { state: 'ready', syncedAt: '2026-11-05T00:00:00Z', page: 1, pageSize: 20, total: indexes.length,
    items: indexes.slice(0, 20).map(i => ({ id: `acr-${i}`, repository: `training/network-lab-${i}`, tag: 'v1', instance: 'ACR-layout', region: 'cn-beijing', domains: ['registry.cn-beijing.example.com'], status: 'NORMAL' })) };
  if (path === '/admin/image-catalog/custom' || path === '/admin/image-catalog/public') return { snapshots: snapshots.map(snapshot => ({ ...snapshot, provider, regionId: provider === 'tencent_cloud' ? 'ap-beijing' : snapshot.regionId })), catalogItems: [] };
  if (path === '/admin/billing/entries') return { version: 2, startAt: '2026-10-01', endAt: '2026-11-05', mode: 'resource', page: 1, pageSize: 20, total: indexes.length,
    items: indexes.slice(0, 20).map(i => ({ id: `single:${i}`, kind: 'single', name: `布局账目-${i}`, ownerUserId: profile.id, ownerUsername: profile.username, createdAt: '2026-11-05T00:00:00Z', instanceStatus: 'running', lifecycleStatus: 'active', reconciliationStatus: 'current', billingStatus: 'issued', amounts: [{ currency: 'CNY', pretaxAmount: i + 0.125 }], resourceCount: 1, pendingResourceCount: 0 })), currencyTotals: [], filteredAmounts: [], pendingResourceCount: 0, queryStatus: { queuedCount: 0, runningCount: 0 } };
  return fixture.payload(url);
}

(async()=>{const browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage']});const errors=[],reports=[];
try{for(const theme of ['cel','data-dense']){const context=await browser.newContext({viewport:{width:Number(process.env.R01_WIDTH||1440),height:960},serviceWorkers:'block',reducedMotion:'reduce'});await context.addInitScript(({profile,theme})=>{localStorage.setItem('aliyun-cyber-range-admin-session',JSON.stringify({token:'offline-layout-test',profile}));localStorage.setItem('range-platform-theme',theme)}, {profile,theme});
await context.route('**/*',async route=>{const request=route.request(),url=new URL(request.url());if(url.origin===base.origin&&!url.pathname.startsWith('/api/'))return route.continue();const headers={'access-control-allow-origin':'*','access-control-allow-headers':'authorization, content-type, x-cloud-workspace-id','access-control-allow-methods':'GET, OPTIONS'};if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});if(request.method()!=='GET'){errors.push('Unexpected write '+request.method()+' '+url.pathname);return route.abort();}try{return route.fulfill({json:payload(url),headers});}catch(e){errors.push(e.message);return route.abort();}});
const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(20000);
for(const [id,path] of [['images','/admin/image-center'],['instances','/admin/instances'],['templates','/admin/scenarios'],['ranges','/admin/ranges'],['nodes','/admin/ranges/ui-range-0'],['billing','/admin/billing']]){await page.goto(new URL(path,base).href);await page.locator('table:visible').first().waitFor();await page.waitForFunction(()=>[...document.querySelectorAll('table')].some(t=>t.getBoundingClientRect().width>0&&t.tBodies[0]?.rows.length>0));await page.screenshot({path:artifacts+'/'+theme+'-'+id+'.png'});reports.push({id,theme,path,headers:await page.locator('table:visible').first().locator('th').allTextContents(),actions:await page.locator('button:visible').allTextContents(),overflow:await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2)});}
await context.close();}fs.writeFileSync(artifacts+'/baseline.json',JSON.stringify({reports,errors},null,2));console.log(JSON.stringify({pages:reports.length,errors}));assert.deepEqual(errors,[]);}finally{await browser.close();}})().catch(e=>{console.error(e.stack);process.exitCode=1});
