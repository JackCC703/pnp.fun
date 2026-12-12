import {AsyncLocalStorage} from 'node:async_hooks';
import {channel} from 'node:diagnostics_channel';

// The SDK's private clients all use Node fetch. Observe request starts without
// replacing fetch or logging the endpoint (its path can contain the API key).
export function studioRpcUsage(endpoint){
 const {origin,pathname}=new URL(endpoint);
 const requests=channel('undici:request:create'),scope=new AsyncLocalStorage();
 const counts={reader:0,signer:0};
 return {
  usage:()=>({...counts}),
  asReader:operation=>{
   const step=scope.getStore();
   return step?scope.run({...step,role:'reader'},operation):operation();
  },
  async duringStep(operation){
   const stepId=Symbol();
   function observe({request}){
    const current=scope.getStore();
    if(current?.stepId===stepId&&request.method==='POST'&&request.origin===origin&&request.path===pathname)
     counts[current.role]++;
   }
   requests.subscribe(observe);
   try{return await scope.run({stepId,role:'signer'},operation);}
   finally{requests.unsubscribe(observe);}
  },
 };
}
