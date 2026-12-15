import test from 'node:test';
import assert from 'node:assert/strict';
import {GitHub} from '../src/github.mjs';

const REPO='owner/research';

test('403 with x-ratelimit-remaining > 0 and retry-after sets GITHUB_RATE_LIMIT and retryAfterSeconds',async()=>{
  const waits=[];
  const gh=new GitHub({
    repository:REPO,
    token:'test-token',
    retryWait:async ms=>{waits.push(ms);},
    maxRateLimitRetries:0,
    fetcher:async()=>new Response(JSON.stringify({message:'Forbidden'}),{
      status:403,
      headers:{'x-ratelimit-remaining':'4953','retry-after':'30'},
    }),
  });
  await assert.rejects(
    gh.request('/pulls/1'),
    err=>err.message==='GitHub 403'&&err.code==='GITHUB_RATE_LIMIT'&&err.retryAfterSeconds===30,
  );
  assert.deepEqual(waits,[]);
});

test('403 with x-ratelimit-remaining > 0 and secondary rate limit body (no retry-after) defaults retryAfterSeconds to 60',async()=>{
  for(const msg of [
    'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
    'You have triggered an abuse detection mechanism and have been temporarily blocked from content creation.',
  ]){
    const gh=new GitHub({
      repository:REPO,
      token:'test-token',
      retryWait:async()=>{},
      maxRateLimitRetries:0,
      fetcher:async()=>new Response(JSON.stringify({message:msg}),{
        status:403,
        headers:{'x-ratelimit-remaining':'4953'},
      }),
    });
    await assert.rejects(
      gh.request('/pulls/1'),
      err=>err.message==='GitHub 403'&&err.code==='GITHUB_RATE_LIMIT'&&err.retryAfterSeconds===60,
    );
  }
});

test('429 with retry-after sets GITHUB_RATE_LIMIT and retryAfterSeconds (numeric and HTTP-date)',async()=>{
  const ghNumeric=new GitHub({
    repository:REPO,
    token:'test-token',
    retryWait:async()=>{},
    maxRateLimitRetries:0,
    fetcher:async()=>new Response('',{status:429,headers:{'retry-after':'15'}}),
  });
  await assert.rejects(
    ghNumeric.request('/pulls/1'),
    err=>err.message==='GitHub 429'&&err.code==='GITHUB_RATE_LIMIT'&&err.retryAfterSeconds===15,
  );

  const futureDate=new Date(Date.now()+20_000).toUTCString();
  const ghDate=new GitHub({
    repository:REPO,
    token:'test-token',
    retryWait:async()=>{},
    maxRateLimitRetries:0,
    fetcher:async()=>new Response('',{status:429,headers:{'retry-after':futureDate}}),
  });
  await assert.rejects(
    ghDate.request('/pulls/1'),
    err=>err.message==='GitHub 429'&&err.code==='GITHUB_RATE_LIMIT'&&err.retryAfterSeconds>=18&&err.retryAfterSeconds<=22,
  );
});

test('403 with x-ratelimit-remaining > 0 and non-rate-limit body does NOT set GITHUB_RATE_LIMIT',async()=>{
  let calls=0;
  const waits=[];
  const gh=new GitHub({
    repository:REPO,
    token:'test-token',
    retryWait:async ms=>{waits.push(ms);},
    fetcher:async()=>{
      calls++;
      return new Response(JSON.stringify({message:'Resource not accessible by integration'}),{
        status:403,
        headers:{'x-ratelimit-remaining':'4953'},
      });
    },
  });
  await assert.rejects(
    gh.request('/pulls/1'),
    err=>err.message==='GitHub 403'&&err.code===undefined&&err.retryAfterSeconds===undefined,
  );
  assert.equal(calls,1);
  assert.deepEqual(waits,[]);
});

test('GET and graphql() retry secondary rate limits in-place using wait and succeed on retry',async()=>{
  // REST GET retries up to maxRateLimitRetries (default 2) and succeeds on 3rd attempt.
  let restCalls=0;
  const restWaits=[];
  const ghRest=new GitHub({
    repository:REPO,
    token:'test-token',
    retryWait:async ms=>{restWaits.push(ms);},
    fetcher:async()=>{
      restCalls++;
      if(restCalls===1){
        return new Response(JSON.stringify({message:'You have exceeded a secondary rate limit'}),{
          status:403,
          headers:{'x-ratelimit-remaining':'4953'},
        });
      }
      if(restCalls===2){
        return new Response('',{
          status:429,
          headers:{'x-ratelimit-remaining':'4952','retry-after':'15'},
        });
      }
      return new Response(JSON.stringify({number:42}),{status:200});
    },
  });
  const pr=await ghRest.request('/pulls/42');
  assert.deepEqual(pr,{number:42});
  assert.equal(restCalls,3);
  assert.deepEqual(restWaits,[60_000,15_000]);

  // GraphQL retries on 403/429 secondary rate limit and succeeds on retry.
  let gqlCalls=0;
  const gqlWaits=[];
  const ghGql=new GitHub({
    repository:REPO,
    token:'test-token',
    retryWait:async ms=>{gqlWaits.push(ms);},
    fetcher:async()=>{
      gqlCalls++;
      if(gqlCalls===1){
        return new Response(JSON.stringify({message:'You have exceeded a secondary rate limit'}),{
          status:403,
          headers:{'x-ratelimit-remaining':'4950','retry-after':'30'},
        });
      }
      return new Response(JSON.stringify({data:{repository:{id:'R_1'}}}),{status:200});
    },
  });
  const data=await ghGql.graphql('query { repository { id } }');
  assert.deepEqual(data,{repository:{id:'R_1'}});
  assert.equal(gqlCalls,2);
  assert.deepEqual(gqlWaits,[30_000]);

  // Bounded retries: throws GITHUB_RATE_LIMIT after maxRateLimitRetries exhausted.
  let exhaustedCalls=0;
  const exhaustedWaits=[];
  const ghExhausted=new GitHub({
    repository:REPO,
    token:'test-token',
    retryWait:async ms=>{exhaustedWaits.push(ms);},
    maxRateLimitRetries:2,
    fetcher:async()=>{
      exhaustedCalls++;
      return new Response('',{status:429,headers:{'retry-after':'10'}});
    },
  });
  await assert.rejects(
    ghExhausted.request('/pulls/1'),
    err=>err.code==='GITHUB_RATE_LIMIT'&&err.retryAfterSeconds===10,
  );
  assert.equal(exhaustedCalls,3);
  assert.deepEqual(exhaustedWaits,[10_000,10_000]);

  // Does not sleep/retry when retryAfterSeconds exceeds maxRateLimitWaitMs.
  let longCalls=0;
  const longWaits=[];
  const ghLong=new GitHub({
    repository:REPO,
    token:'test-token',
    retryWait:async ms=>{longWaits.push(ms);},
    maxRateLimitWaitMs:90_000,
    fetcher:async()=>{
      longCalls++;
      return new Response('',{status:429,headers:{'retry-after':'120'}});
    },
  });
  await assert.rejects(
    ghLong.request('/pulls/1'),
    err=>err.code==='GITHUB_RATE_LIMIT'&&err.retryAfterSeconds===120,
  );
  assert.equal(longCalls,1);
  assert.deepEqual(longWaits,[]);
});

test('mutating requests (POST, PUT, PATCH, DELETE) NEVER auto-retry and throw GITHUB_RATE_LIMIT immediately',async()=>{
  for(const method of ['POST','PUT','PATCH','DELETE']){
    let calls=0;
    const waits=[];
    const gh=new GitHub({
      repository:REPO,
      token:'test-token',
      retryWait:async ms=>{waits.push(ms);},
      fetcher:async()=>{
        calls++;
        return new Response(JSON.stringify({message:'You have exceeded a secondary rate limit'}),{
          status:403,
          headers:{'x-ratelimit-remaining':'4953','retry-after':'15'},
        });
      },
    });
    await assert.rejects(
      gh.request('/pulls/1/merge',{method,body:{sha:'a'.repeat(40)}}),
      err=>err.message==='GitHub 403'&&err.code==='GITHUB_RATE_LIMIT'&&err.retryAfterSeconds===15,
    );
    assert.equal(calls,1,`${method} must not auto-retry`);
    assert.deepEqual(waits,[],`${method} must not sleep`);
  }
});

test('readToken isolates GET and graphql() reads while POST/PUT/PATCH/DELETE always use token',async()=>{
  const seen=[];
  const gh=new GitHub({
    repository:REPO,
    token:'write-github-token',
    readToken:'read-executor-token',
    fetcher:async(url,init)=>{
      seen.push({url,method:init.method,auth:init.headers.Authorization});
      if(url.endsWith('/graphql'))return new Response(JSON.stringify({data:{ok:true}}),{status:200});
      return new Response(JSON.stringify({ok:true}),{status:200});
    },
  });

  await gh.request('/pulls/1');
  await gh.graphql('query { viewer { login } }');
  for(const method of ['POST','PUT','PATCH','DELETE']){
    await gh.request('/check-runs',{method,body:{name:'open-mathematics/finalized'}});
  }

  assert.deepEqual(seen.map(s=>[s.method,s.url.endsWith('/graphql')?'graphql':'rest',s.auth]),[
    ['GET','rest','Bearer read-executor-token'],
    ['POST','graphql','Bearer read-executor-token'],
    ['POST','rest','Bearer write-github-token'],
    ['PUT','rest','Bearer write-github-token'],
    ['PATCH','rest','Bearer write-github-token'],
    ['DELETE','rest','Bearer write-github-token'],
  ]);
});

test('GITHUB_READ_TOKEN env default applies only to authenticated GitHub instances',async()=>{
  const prev=process.env.GITHUB_READ_TOKEN;
  process.env.GITHUB_READ_TOKEN='  env-read-token  ';
  try{
    const authSeen=[];
    const authed=new GitHub({
      repository:REPO,
      token:'write-github-token',
      fetcher:async(url,init)=>{
        authSeen.push({method:init.method,url,auth:init.headers.Authorization});
        if(url.endsWith('/graphql'))return new Response(JSON.stringify({data:{ok:true}}),{status:200});
        return new Response(JSON.stringify({ok:true}),{status:200});
      },
    });
    await authed.request('/pulls/1');
    await authed.graphql('query { viewer { login } }');
    await authed.request('/pulls/1/merge',{method:'PUT',body:{sha:'a'.repeat(40)}});
    assert.deepEqual(authSeen.map(s=>s.auth),[
      'Bearer env-read-token',
      'Bearer env-read-token',
      'Bearer write-github-token',
    ]);

    // Unauthenticated GitHub instance must NEVER pick up GITHUB_READ_TOKEN.
    const unauthSeen=[];
    const unauthed=new GitHub({
      repository:REPO,
      fetcher:async(url,init)=>{
        unauthSeen.push(init.headers.Authorization);
        return new Response(JSON.stringify({ok:true}),{status:200});
      },
    });
    await unauthed.request('/pulls/1');
    assert.deepEqual(unauthSeen,[undefined]);
    await assert.rejects(unauthed.graphql('query { viewer { login } }'),/GitHub token required for GraphQL/);
  }finally{
    if(prev===undefined)delete process.env.GITHUB_READ_TOKEN;
    else process.env.GITHUB_READ_TOKEN=prev;
  }
});

