// One executor lock owns one writer. Never let a queued sender observe an
// earlier sender's nonce until the hash is durable. Receipt polling, signed
// proof checks and unrelated reads do not need either writer.
function serial(){
 let tail=Promise.resolve();
 return operation=>{
  const result=tail.then(operation);
  tail=result.then(()=>{},()=>{});
  return result;
 };
}

export function pipelineConcurrency(env){
 const raw=String(env.OPEN_WORKER_CONCURRENCY??'').trim();
 return /^[1-8]$/.test(raw)?Number(raw):1;
}

export function createPipelineWriter(){
 const evidence=serial(),send=serial(),nonces=new Map();
 let stopped=false;
 const stop=()=>{stopped=true;};
 const fail=reason=>Object.assign(Error(reason),{fatal:true});
 function broadcast(sender,operation){
  return send(async()=>{
   if(stopped)throw fail('Concurrent worker stopped before broadcast');
   const address=sender.toLowerCase();
   let reserved=false;
   try{
    const result=await operation(nonce=>{
     if(stopped||reserved||!Number.isSafeInteger(nonce)||nonce<0||nonce<=(nonces.get(address)??-1))
      throw fail('Concurrent worker cannot confirm a fresh signer nonce');
     nonces.set(address,nonce);
     reserved=true;
    });
    if(!reserved)throw fail('Concurrent broadcast did not reserve a signer nonce');
    return result;
   }catch(error){
    // A provider error may follow a successful broadcast. Do not allow
    // any queued signature until the next process reconciles the journal.
    stop();
    throw error;
   }
  });
 }
 return Object.freeze({evidence,broadcast,stop,get stopped(){return stopped;}});
}
