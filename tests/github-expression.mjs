// A small evaluator for the GitHub Actions expressions the rendered workflows use, with
// GitHub's own comparison rules. It exists because those rules are easy to get wrong:
// a context value that is not set is null, and null compared with a string makes both
// numbers, so null == '0' is true. (Seen live on 12 Dec 2026: a job guarded by
// `!contains(fromJSON('["0","off","false"]'), vars.X)` was skipped with X unset.)
//
// Covered: null, true, false, numbers, 'strings', context access (a.b, a['b'], a[expr]),
// ! == != && ||, parentheses, and contains, startsWith, endsWith, format, fromJSON.
// Anything else throws, so a test never passes on an expression it could not read.

function tokenize(source){
 const tokens=[];
 let i=0;
 while(i<source.length){
  const c=source[i];
  if(/\s/.test(c)){i++;continue;}
  if(c==="'"){
   let value='';i++;
   for(;;){
    if(i>=source.length)throw Error('Unterminated string');
    if(source[i]==="'"){if(source[i+1]==="'"){value+="'";i+=2;continue;}i++;break;}
    value+=source[i++];
   }
   tokens.push({type:'string',value});continue;
  }
  const two=source.slice(i,i+2);
  if(['==','!=','&&','||'].includes(two)){tokens.push({type:two});i+=2;continue;}
  if('()[],.!'.includes(c)){tokens.push({type:c});i++;continue;}
  const number=source.slice(i).match(/^-?\d+(\.\d+)?/);
  if(number){tokens.push({type:'number',value:Number(number[0])});i+=number[0].length;continue;}
  const name=source.slice(i).match(/^[A-Za-z_][A-Za-z0-9_-]*/);
  if(name){tokens.push({type:'name',value:name[0]});i+=name[0].length;continue;}
  throw Error(`Unsupported expression syntax at ${JSON.stringify(source.slice(i,i+20))}`);
 }
 return tokens;
}

const toNumber=value=>{
 if(value===null||value===undefined)return 0;
 if(typeof value==='boolean')return value?1:0;
 if(typeof value==='number')return value;
 if(typeof value==='string'){const text=value.trim();return text===''?0:Number(text);}
 return NaN;
};
const toText=value=>value===null||value===undefined?'':typeof value==='object'?(Array.isArray(value)?'Array':'Object'):String(value);
const truthy=value=>!(value===null||value===undefined||value===false||value===0||value===''||(typeof value==='number'&&Number.isNaN(value)));

/** GitHub's `==`: strings ignore case; values of different types are compared as numbers. */
export function looseEqual(a,b){
 a??=null;b??=null;
 if(typeof a==='object'&&a!==null||typeof b==='object'&&b!==null)return a===b;
 if(typeof a===typeof b&&a!==null)return typeof a==='string'?a.toLowerCase()===b.toLowerCase():a===b;
 if(a===null&&b===null)return true;
 return toNumber(a)===toNumber(b);
}

const functions={
 contains:(search,item)=>Array.isArray(search)?search.some(element=>looseEqual(element,item)):toText(search).toLowerCase().includes(toText(item).toLowerCase()),
 startsWith:(text,prefix)=>toText(text).toLowerCase().startsWith(toText(prefix).toLowerCase()),
 endsWith:(text,suffix)=>toText(text).toLowerCase().endsWith(toText(suffix).toLowerCase()),
 format:(template,...args)=>toText(template).replace(/\{(\d+)\}/g,(_,index)=>{
  if(Number(index)>=args.length)throw Error('format: missing argument '+index);
  return toText(args[Number(index)]);
 }),
 fromJSON:text=>JSON.parse(toText(text)),
};

/** Evaluate `source` (with or without its `${{ }}`) against `context`, e.g. {github:{...},vars:{...}}. */
export function evaluateExpression(source,context={}){
 const wrapped=source.trim().match(/^\$\{\{([\s\S]*)\}\}$/);
 const tokens=tokenize(wrapped?wrapped[1]:source);
 let at=0;
 const peek=()=>tokens[at]?.type;
 const take=type=>{if(peek()!==type)throw Error(`Expected ${type}, found ${peek()??'the end'}`);return tokens[at++];};
 const property=(value,key)=>value!==null&&value!==undefined&&typeof value==='object'&&Object.hasOwn(value,key)?value[key]??null:null;
 function primary(){
  const token=tokens[at++];
  if(!token)throw Error('Unexpected end of expression');
  if(token.type==='string'||token.type==='number')return token.value;
  if(token.type==='('){const value=or();take(')');return value;}
  if(token.type!=='name')throw Error('Unexpected '+token.type);
  if(token.value==='null')return null;
  if(token.value==='true')return true;
  if(token.value==='false')return false;
  if(peek()==='('){
   const fn=functions[token.value]??(typeof context[token.value]==='function'?context[token.value]:null);
   if(!fn)throw Error('Unsupported function '+token.value);
   at++;
   const args=[];
   if(peek()!==')')for(;;){args.push(or());if(peek()===','){at++;continue;}break;}
   take(')');
   return fn(...args);
  }
  if(!Object.hasOwn(context,token.value))throw Error('Unknown context '+token.value);
  return context[token.value]??null;
 }
 function postfix(){
  let value=primary();
  for(;;){
   if(peek()==='.'){at++;value=property(value,take('name').value);}
   else if(peek()==='['){at++;const key=or();take(']');value=property(value,typeof key==='number'?key:toText(key));}
   else return value;
  }
 }
 const not=()=>{if(peek()==='!'){at++;return !truthy(not());}return postfix();};
 function equality(){
  let left=not();
  while(peek()==='=='||peek()==='!='){const negate=tokens[at++].type==='!=';const equal=looseEqual(left,not());left=negate?!equal:equal;}
  return left;
 }
 function and(){let left=equality();while(peek()==='&&'){at++;const right=equality();left=truthy(left)?right:left;}return left;}
 function or(){let left=and();while(peek()==='||'){at++;const right=and();left=truthy(left)?left:right;}return left;}
 const value=or();
 if(at!==tokens.length)throw Error('Unexpected '+peek());
 return value;
}

export const expressionIsTrue=(source,context)=>truthy(evaluateExpression(source,context));
