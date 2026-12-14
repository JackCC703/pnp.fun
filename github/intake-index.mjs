import {readEvidenceFile,serializeEvidenceFile} from './evidence-file.mjs';

export const intakeIndexPath=contract=>{
 if(!/^0x[\da-f]{40}$/i.test(contract))throw Error('Invalid intake ledger');
 return 'intake/'+contract.toLowerCase()+'.json';
};
const recordId=/^pr-[1-9][0-9]*-[a-f0-9]{12}-[a-f0-9]{12}$/;
const hash=/^[a-f0-9]{64}$/;
export function validateIntakeRows(data){
 if(data.version!==1||!Array.isArray(data.records)||!data.records.every(row=>row&&typeof row.id==='string'&&recordId.test(row.id)&&
  typeof row.statement_hash==='string'&&
  hash.test(row.statement_hash)&&Array.isArray(row.declarations)&&row.declarations.length<=200&&row.declarations.every(n=>typeof n==='string')))
  throw Error('Malformed intake index');
 return data.records;
}
export async function readIntakeRows(github,contract){
 const found=await readEvidenceFile(github,intakeIndexPath(contract));
 return found?validateIntakeRows(found.data):[];
}
export function creditedIntakeRow(report){
 const e=report.attestation?.evidence,i=e?.intake;
 if(report.status!=='credited'||report.record?.status!=='credited'||e?.evidence_kind!=='formal'||
    !hash.test(e.statement_hash)||e.statement_hash!==i?.statement_hash||!recordId.test(report.id))return;
 return {id:report.id,statement_hash:e.statement_hash,declarations:i.target?.declarations??i.declarations??[],
  probe:i.probe,truncated:i.target?.truncated??i.truncated??false};
}
// Separate from the queue index and the settlement journal. A missed write can
// be recovered from the credited report. Re-read the current blob on conflict.
export async function indexCreditedStatement(github,contract,row){
 const file=intakeIndexPath(contract);
 for(let attempt=0;attempt<3;attempt++){
  const found=await readEvidenceFile(github,file);
  const records=found?validateIntakeRows(found.data):[];
  if(records.some(r=>r.id===row.id))return;
  const data={version:1,records:[...records,row]};
  validateIntakeRows(data);
  const content=serializeEvidenceFile(file,data).toString('base64');
  try{
   await github.request('/contents/'+file,{method:'PUT',body:{branch:'evidence',message:'Index credited statement '+row.id,
    content,...(found?{sha:found.sha}:{})}});
   return;
  }catch(error){if(attempt===2||!/^GitHub (409|422)$/.test(error.message))throw error;}
 }
}
