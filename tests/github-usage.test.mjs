import test from 'node:test';
import assert from 'node:assert/strict';
import {GitHub} from '../src/github.mjs';
import {githubUsageLine} from '../github/open-batch-drain.mjs';

const response=(headers,{status=200,body={}}={})=>({ok:status<400,status,headers:new Map(Object.entries(headers)),json:async()=>body});

test('the client counts requests and keeps the latest remaining limit', async()=>{
 const replies=[
  response({'x-ratelimit-remaining':'812','x-ratelimit-limit':'1000','x-ratelimit-reset':'1797100000','x-ratelimit-resource':'core'}),
  response({}),
  response({'x-ratelimit-remaining':'810','x-ratelimit-limit':'1000','x-ratelimit-reset':'1797100000'},{status:404}),
 ];
 const github=new GitHub({repository:'o/r',token:'t',fetcher:async()=>replies.shift()});
 assert.deepEqual(github.usage(),{requests:0});
 await github.request('/a');
 assert.deepEqual(github.usage(),{requests:1,remaining:812,limit:1000,reset:1797100000,resource:'core'});
 // A response without the headers (a test double, a proxy) leaves the last reading in place.
 await github.request('/b');
 assert.equal(github.usage().requests,2);
 assert.equal(github.usage().remaining,812);
 // A refused request is counted and read too.
 await assert.rejects(github.request('/c'),/GitHub 404/);
 assert.equal(github.usage().requests,3);
 assert.equal(github.usage().remaining,810);
});

test('a response with no header object does not break a request', async()=>{
 const github=new GitHub({repository:'o/r',token:'t',fetcher:async()=>({ok:true,status:200,json:async()=>({ok:1})})});
 assert.deepEqual(await github.request('/a'),{ok:1});
 assert.deepEqual(github.usage(),{requests:1});
});

test('the step line states requests made and what is left', ()=>{
 const item={commentId:7};
 assert.equal(githubUsageLine({kind:'start',item,before:{requests:10},after:{requests:131,remaining:640,limit:1000,reset:1797100000},now:1797100000_000-25*60_000}),
  "Pipeline: start step for claim 7 made 121 GitHub request(s); 640 of 1000 left in the token's limit, reset in 25m.");
 assert.equal(githubUsageLine({kind:'merge',item,before:{requests:0},after:{requests:3},now:0}),
  'Pipeline: merge step for claim 7 made 3 GitHub request(s).');
});
