import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {GitHub} from '../src/github.mjs';
import {openClaimStillMergeable,readCanonicalTree} from '../src/canonical-ancestor.mjs';

const base='a'.repeat(40),head='b'.repeat(40),next='c'.repeat(40),tree='d'.repeat(40);
const commit=sha=>({sha,tree:{sha:tree},parents:[{sha:base}]});
const listing={sha:tree,truncated:false,tree:[{type:'blob',path:'LICENSE',sha:base}]};
const comparison=sha=>({status:'ahead',behind_by:0,ahead_by:1,base_commit:{sha:base},merge_base_commit:{sha:base},commits:[{sha}]});
const repo='owned/research';
function client(reply){
  return new GitHub({repository:repo,fetcher:async(url,options)=>{
    const result=reply(url.split('/repos/'+repo)[1],options);
    return result instanceof Response?result:Response.json(result);
  }});
}

test('three liveness checks read live refs and rules every time and reuse only identical Git objects',async()=>{
  let live=head;
  const github=client(path=>{
    if(path==='/git/ref/heads/research')return {object:{type:'commit',sha:live}};
    if(path==='/rules/branches/research?per_page=100')return [];
    if(path==='/compare/'+base+'...'+live)return comparison(live);
    if(path==='/git/commits/'+live)return commit(live);
    if(path==='/git/trees/'+tree+'?recursive=1')return listing;
    throw Error(path);
  });
  const claim={base,branch:'research',submission_path:'research/submissions/demo.json'};
  const check=()=>openClaimStillMergeable({github,claim,pr:{base:{sha:live}}});
  for(let i=0;i<3;i++)assert.equal((await check()).ok,true);
  assert.deepEqual(github.usage(),{requests:9});
  assert.deepEqual(github.requestCounts(),{cached:6,graphql:0,write:0,evidence:0,actions:0,git:6,pulls:0,other:3});
  live=next;
  assert.equal((await check()).ok,true);
  assert.equal(github.usage().requests,13);
  (await github.commit(head)).tree.sha=next;
  assert.equal((await github.commit(head)).tree.sha,tree);
  (await readCanonicalTree(github,tree)).tree.pop();
  assert.deepEqual(await readCanonicalTree(github,tree),listing);
  assert.equal(github.usage().requests,13);
});

test('mutable reads, abbreviated IDs, alternate query parameters and writes never hit the cache',async()=>{
  const github=client(()=>commit(head));
  const path='/git/commits/'+head;
  await github.commit(head);
  for(const endpoint of ['/pulls/1','/issues/comments/2','/rulesets/3','/contents/index.json?ref=evidence',
    '/commits/'+head+'/check-runs','/git/ref/heads/research','/compare/'+head+'...research',path.slice(0,-1),path+'?ref=main']){
    const before=github.usage().requests;
    await github.request(endpoint);
    await github.request(endpoint);
    assert.equal(github.usage().requests,before+2,endpoint);
  }
  const before=github.usage().requests;
  await github.request(path,{method:'POST'});
  await github.request(path,{method:'GET',body:{}});
  assert.equal(github.usage().requests,before+2);
});

test('errors, wrong object identities, incomplete trees and unbound comparisons are retried',async()=>{
  const replies=[new Response('',{status:404}),new Response('{'),commit(next),commit(head),
    {...listing,truncated:true},listing,comparison(next),comparison(head)];
  const github=client(()=>replies.shift());
  await assert.rejects(github.commit(head),/GitHub 404/);
  await assert.rejects(github.commit(head),SyntaxError);
  assert.equal((await github.commit(head)).sha,next);
  assert.equal((await github.commit(head)).sha,head);
  await assert.rejects(readCanonicalTree(github,tree),/Complete immutable tree/);
  assert.deepEqual(await readCanonicalTree(github,tree),listing);
  const path='/compare/'+base+'...'+head;
  await github.request(path);
  assert.deepEqual(await github.request(path),comparison(head));
  assert.deepEqual(await github.request(path),comparison(head));
  assert.equal(github.usage().requests,8);
});

test('only correctly hashed blobs can satisfy a subsequent identical byte-limited request',async()=>{
  const sha=createHash('sha1').update('blob 4\0demo').digest('hex');
  const blob={sha,size:4,encoding:'base64',content:Buffer.from('demo').toString('base64')};
  let calls=0;
  const github=client(()=>++calls===1?{...blob,content:'dGVzdA=='}:blob);
  const path='/git/blobs/'+sha;
  const read=maxResponseBytes=>github.request(path,{maxResponseBytes});
  await read(512);
  assert.deepEqual(await read(512),blob);
  assert.deepEqual(await read(512),blob);
  await assert.rejects(read(1),{code:'RESPONSE_BYTE_LIMIT'});
  assert.equal(calls,3);
});

test('least recently used entries are evicted by count and byte budget',async()=>{
  const github=client(path=>commit(path.split('/').pop()));
  const id=i=>i.toString(16).padStart(40,'0');
  for(let i=0;i<128;i++)await github.commit(id(i));
  await github.commit(id(0));
  await github.commit(id(128));
  await github.commit(id(0));
  assert.equal(github.usage().requests,129);
  await github.commit(id(1));
  assert.equal(github.usage().requests,130);
  const large=client(path=>({...commit(path.split('/').pop()),message:'a'.repeat(1024*1024)}));
  for(let i=0;i<16;i++)await large.commit(id(i));
  await large.commit(id(15));
  await large.commit(id(0));
  assert.equal(large.usage().requests,17);
});
