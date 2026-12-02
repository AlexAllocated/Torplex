import { expect, test } from '@playwright/test';
import { conversationFixture } from './fixtures/conversation-ui';
const baseUrl=process.env.TORPLEX_E2E_MOCK_URL;
test.beforeEach(()=>test.skip(!baseUrl,'TORPLEX_E2E_MOCK_URL is required; all media are synthetic.'));

test('unfinished show Remove explains preservation, cancels safely and reuses cleanup identity on retry',async({page})=>{
  const state=await conversationFixture(page);
  const unfinished:any={id:'unfinished',title:'Unfinished Halloween',year:2015,type:'show',allSeasons:true,requiredSeasons:[1],catalogComplete:true,units:[{key:'S01E01',season:1,episode:1,title:'Still needed',status:'missing'}]};
  const finished:any={id:'finished',title:'Finished Movie',year:2020,type:'movie',requiredSeasons:[],catalogComplete:true,units:[{key:'movie',title:'Finished Movie',status:'complete'}]};
  state.requests=[{id:'ingest-ui-removal',status:'paused',prompt:'Synthetic media',sources:[],works:[unfinished,finished]}];
  await page.route('**/api/session',route=>route.fulfill({json:{authenticated:true,user:{name:'Synthetic operator'},required:false}}));
  const status={generatedAt:new Date().toISOString(),disk:{size:'1 TiB',used:'100 GiB',available:'900 GiB',usePercent:'10%'},totals:{totalItems:0,activeItems:0,completedItems:0,percent:0,activePercent:0,totalBytes:0,doneBytes:0},items:[],batchLogTail:''};
  await page.route('**/api/status{,?*}',route=>route.fulfill({json:status}));
  await page.route('**/api/events{,?*}',route=>route.fulfill({contentType:'text/event-stream',body:`event: status\ndata: ${JSON.stringify(status)}\n\n`}));
  const calls:any[]=[];
  await page.route('**/api/ingest/remove-work',async route=>{
    const args=route.request().postDataJSON();calls.push(args);
    expect(args).toMatchObject({requestId:'ingest-ui-removal',workId:'unfinished'});expect(args.operationId).toMatch(/^[a-z0-9_-]{16,100}$/i);
    if(calls.length===1){await route.fulfill({status:409,json:{error:'Cleanup is still stopping. Please try again.'}});return;}
    state.requests[0].works=[finished];await route.fulfill({json:{removed:true,plexMediaPreserved:true}});
  });
  await page.goto(baseUrl!);
  const remove=page.getByRole('button',{name:'Remove Unfinished Halloween (2015) from downloads',exact:true});
  await expect(remove).toBeVisible();await expect(page.getByRole('button',{name:'Clear Finished Movie (2020) from downloads',exact:true})).toBeVisible();
  page.once('dialog',async dialog=>{expect(dialog.message()).toContain('Plex media stays in place.');expect(dialog.message()).toContain('partial files');await dialog.dismiss();});
  await remove.click();expect(calls).toHaveLength(0);
  page.once('dialog',dialog=>dialog.accept());await remove.click();await expect(page.getByRole('alert')).toHaveText('Cleanup is still stopping. Please try again.');await expect(remove).toBeEnabled();
  page.once('dialog',dialog=>dialog.accept());await remove.click();await expect(remove).toHaveCount(0);expect(calls[0].operationId).toBe(calls[1].operationId);
  await expect(page.getByRole('button',{name:'Clear Finished Movie (2020) from downloads',exact:true})).toBeVisible();
});
