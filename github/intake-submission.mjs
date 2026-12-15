// The branch filter alone also admits maintenance such as pq-ratchets#15.
// An ordinary research submission adds two files. Leave incomplete data alone.
const record=/^research\/submissions\/[a-z0-9][a-z0-9-]{0,63}\.json$/;
export function addsResearchRecord(files){
 if(!files||!Array.isArray(files.nodes)||files.pageInfo?.hasNextPage!==false)return null;
 return files.nodes.some(f=>f?.changeType==='ADDED'&&typeof f.path==='string'&&record.test(f.path));
}
export async function isResearchSubmissionPr(github,number){
 const files=await github.request('/pulls/'+number+'/files?per_page=100');
 return Array.isArray(files)&&files.length<100&&
  files.some(f=>f?.status==='added'&&typeof f.filename==='string'&&record.test(f.filename));
}
export async function currentResearchHead(github,pr,branch){
 if(!/^[a-f0-9]{40}$/.test(pr.headSha||''))return false;
 const live=await github.request('/pulls/'+pr.number);
 return live?.state==='open'&&live.merged!==true&&live.number===pr.number&&live.base?.ref===branch&&live.head?.sha===pr.headSha;
}
