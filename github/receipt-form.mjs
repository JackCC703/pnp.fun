export const isShortReceipt=value=>value?.form==='short-v1';

function copyScalars(target,source,keys){
 for(const key of keys){
  const value=source?.[key];
  if(value===null||['number','string','boolean'].includes(typeof value))target[key]=value;
 }
}

// Reports keep the outcome and its binding. Calldata and consensus history live in Studio.
export function shortReceipt(receipt){
 const form={form:'short-v1'};
 copyScalars(form,receipt,['hash','from_address','to_address','status','statusName','status_name',
  'result','result_name','resultName','txExecutionResult','txExecutionResultName']);
 const leaders=receipt.consensus_data?.leader_receipt;
 copyScalars(form,isShortReceipt(receipt)?receipt:Array.isArray(leaders)?leaders[0]:leaders,['execution_result']);
 copyScalars(form,receipt,['leader_only','appealed','num_of_rounds']);
 if(receipt.lifecycle&&typeof receipt.lifecycle==='object'){
  form.lifecycle={};
  copyScalars(form.lifecycle,receipt.lifecycle,['state','outcome']);
 }
 copyScalars(form,receipt,['created_at','timestamp_awaiting_finalization','last_vote_timestamp','nonce']);
 return form;
}
