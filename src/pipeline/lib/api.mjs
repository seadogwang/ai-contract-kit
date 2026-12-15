import path from 'node:path';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {readText,readJson,uniq,toPosix} from './util.mjs';
import {SCAN_CONFIG,REPOS} from '../config.mjs';

const API_CONFIG = SCAN_CONFIG.api || {};

function ruleMatches(rule,ctx){
  if(!rule||typeof rule!=='object')return false;
  if(rule.repo&&rule.repo!==ctx.repo)return false;
  if(rule.method&&rule.method!==ctx.method)return false;
  if(rule.path&&rule.path!==ctx.url)return false;
  if(rule.pathPrefix&&!ctx.url.startsWith(rule.pathPrefix))return false;
  if(rule.pathRegex){try{if(!new RegExp(rule.pathRegex).test(ctx.url))return false;}catch{return false;}}
  return true;
}

export function splitArgs(src){
  const out=[]; let depth=0,start=0;
  for(const m of src.matchAll(/"(?:\\.|[^"\\])*"|[(){}<>\[\],]/g)){
    const c=m[0];
    if('({[<'.includes(c)) depth++;
    else if(')}]>'.includes(c)) depth--;
    else if(c===','&&!depth){out.push(src.slice(start,m.index).trim());start=m.index+1;}
  }
  return [...out,src.slice(start).trim()].filter(Boolean);
}
function val(s,dict){return s.split('+').map(x=>x.trim()).map(x=>x.startsWith('"')?x.slice(1,-1):dict[x]??`【${x}】`).join('');}
export function mappings(an,dict){
  const expr=splitArgs(an.slice(an.indexOf('(')+1,an.lastIndexOf(')'))).find(x=>/^(?:value|path)\s*=/.test(x)||!x.includes('='));
  if(!an.includes('(')||!expr)return [''];
  return splitArgs(expr.replace(/^(?:value|path)\s*=\s*/,'').replace(/^\{|\}$/g,'')).map(x=>val(x,dict));
}
const anns=s=>s.match(/@[\w.]+(?:\s*\((?:[^()"]|"(?:\\.|[^"\\])*"|\([^()]*\))*\))?/g)||[];
const clean=s=>s.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,x=>x.startsWith('"')?x:x.replace(/[^\n]/g,' '));
const short=t=>t.replace(/<.*|\[\]/g,'').split('.').pop();
const upper=s=>s[0]?.toUpperCase()+s.slice(1);
function stripLeadingAnns(s){
  let i=0;
  while(i<s.length){
    while(i<s.length&&/\s/.test(s[i]))i++;
    if(s[i]!=='@')break;
    i++;while(i<s.length&&/[\w.]/.test(s[i]))i++;
    let j=i;while(j<s.length&&/\s/.test(s[j]))j++;
    if(s[j]==='('){
      let d=0,inStr=false;
      for(;j<s.length;j++){
        if(s[j]==='"'&&s[j-1]!=='\\')inStr=!inStr;
        else if(!inStr&&s[j]==='(')d++;
        else if(!inStr&&s[j]===')'){d--;if(!d){j++;break;}}
      }
      i=j;
    }
  }
  return i;
}
function declaration(s){
  s=clean(s);const a=anns(s);for(const x of a)s=s.replace(x,'');
  const m=s.replace(/\b(?:private|public|protected|static|final|volatile|transient)\b/g,' ').split(/[=;]/)[0].trim().match(/^([\w.<>?, \[\]]+)\s+(\w+)$/);
  return m?{type:m[1].replace(/\s/g,''),name:m[2],a}:null;
}
function nodes(root){
  const exe=path.join(path.dirname(process.execPath),'node_modules/@ast-grep/cli/ast-grep.exe');
  const rules=['class_declaration','record_declaration','field_declaration','method_declaration','formal_parameter','interface_declaration'].map(k=>`id: ${k}\nlanguage: Java\nrule:\n  kind: ${k}`).join('\n---\n');
  const r=spawnSync(process.env.AST_GREP||(fs.existsSync(exe)?exe:'ast-grep'),['scan','--inline-rules',rules,'--json=compact','src/main/java'],{cwd:root,encoding:'utf8',maxBuffer:256*1024*1024,timeout:120000});
  if(r.error||r.status!==0)throw Error(r.error||r.stderr||'ast-grep 执行失败');
  const files=new Map();
  for(const n of JSON.parse(r.stdout)){
    const file=toPosix(n.file); if(!files.has(file))files.set(file,[]);
    files.get(file).push({file,line:n.range.start.line+1,kind:n.ruleId,text:n.text,...n.range.byteOffset});
  }
  if(!files.size)throw Error('未找到 Java 声明');return files;
}
export function index(root){
  const classes=[],types={},entities={},mappers={},constants={};
  for(const [file,ns] of nodes(root)){
    ns.sort((a,b)=>a.start-b.start||b.end-a.end);const stack=[];
    for(const n of ns){
      while(stack.length&&n.start>=stack.at(-1).end)stack.pop();
      const p=stack.at(-1);
      if(/^(class|record|interface)_/.test(n.kind)){
        const m=/\b(class|record|interface)\s+(\w+)/.exec(clean(n.text));if(!m)continue;
        const name=m[2],head=clean(n.text).slice(0,m.index),a=anns(head);
        const c={name,file,line:n.line,a,fields:[],methods:[],types:{},consts:{},end:n.end,base:n.text.slice(m.index,m.index+250).match(/extends\s+(\w+)/)?.[1]};
        const table=head.match(/@TableName\s*\(\s*(?:value\s*=\s*)?"(\w+)"/)?.[1];if(table)entities[name]=table;
        const entity=n.text.match(/extends\s+[\w.]*(?:BaseMapper|WebAuditedMapper|ApiAuditedMapper)<([\w.]+)>/)?.[1];if(entity)mappers[name]=short(entity);
        classes.push(c);stack.push(c);(types[name]??=[]).push(c);if(p)types[p.name+'.'+name]=[c];continue;
      }
      if(!p)continue;
      if(n.kind==='method_declaration'){
        const s=clean(n.text);
        const off=stripLeadingAnns(s);
        const sig=s.slice(off);
        const m=/^(?:(?:public|private|protected|static|final|synchronized|abstract|default|native|strictfp)\s+)*(?:<[^>]+>\s+)?([\w.<>?,\s\[\]]+?)\s+(\w+)\s*\(/.exec(sig);
        if(!m)continue;
        const begin=s.indexOf('{',off+m.index+m[0].length);
        const item={file,line:n.line,end:n.end,handler:m[2],responseType:m[1].replace(/\s+/g,' ').trim(),a:anns(s.slice(0,off)),params:[],body:begin<0?'':s.slice(0,begin).replace(/[^\n]/g,' ')+s.slice(begin),owner:p,types:p.types};
        if(!p.methods){stack.push({end:n.end,params:[]});continue;}
        p.methods.push(item);stack.push(item);continue;
      }
      const d=declaration(n.text);if(!d)continue;
      Object.assign(d,{file,line:n.line});
      if(p.params){if(n.kind==='formal_parameter')p.params.push(d);continue;}
      if(n.kind==='field_declaration')p.types[d.name]=short(d.type);
      if(/\bstatic\b/.test(n.text)){
        if(d.type==='String'&&/^[A-Z_0-9]+$/.test(d.name)){
          const v=val(n.text.slice(n.text.indexOf('=')+1,-1),p.consts);p.consts[d.name]=v;constants[p.name+'.'+d.name]=v;
        }continue;
      }
      if(!d.a.some(x=>/^@JsonIgnore\b/.test(x)))p.fields.push(d);
    }
  }
  return {classes,types,constants,entities,mappers};
}
const one=(idx,t)=>idx.types[t]?.length===1?idx.types[t][0]:undefined;
const wire=d=>d.a.join(' ').match(/@JsonProperty\(\s*(?:value\s*=\s*)?"([^"]+)"/)?.[1]||d.name;
function expand(idx,t,prefix='',seen=[]){
  const array=/^(List|Set|Collection)<|\[\]$/.test(t);
  const key=t.replace(/^(List|Set|Collection)<(.+)>$/,'$2').replace(/\[\]$/,'');
  const c=one(idx,key);if(!c||seen.includes(key)||seen.length>5)return [];
  const next=[...seen,key];const out=c.base?expand(idx,c.base,prefix,next):[];
  for(const d of c.fields){
    const name=prefix+wire(d);const constraints=d.a.filter(x=>!/^@(JsonIgnoreProperties|Schema|TableField|TableId)/.test(x));
    out.push({name,javaName:d.name,type:d.type,file:d.file,line:d.line,constraints,required:constraints.some(x=>/^@Not(Null|Empty|Blank)/.test(x))?'声明非空':'未查'});
    out.push(...expand(idx,d.type,name+(/^(List|Set|Collection)<|\[\]$/.test(d.type)?'[].':'.'),next));
  }
  return out;
}
function flatten(fields=[],prefix=''){
  return fields.flatMap(f=>[{...f,name:prefix+f.name,javaName:f.javaName||f.name.replace(/\[\]$/,'')},...flatten(f.fields,prefix+f.name+(/List|\[\]/.test(f.type)?'[].':'.'))]);
}
function inputs(idx,m){
  const out=[];
  for(const d of m.params){
    const an=d.a.find(a=>/^@(RequestBody|RequestParam|RequestHeader|RequestPart|PathVariable|ModelAttribute|CookieValue)\b/.test(a));
    const source=an?.match(/^@(\w+)/)[1]||'ModelAttribute';
    if(!an&&/^(Http|Servlet|Principal|Authentication|BindingResult|RequestContext|OutputStream|Locale)/.test(d.type))continue;
    if(['ModelAttribute','RequestBody'].includes(source)){
      const fields=expand(idx,d.type);
      if(fields.length){out.push(...fields.map(f=>({...f,param:d.name,source})));continue;}
      if(!an&&!/^(String|int|long|Integer|Long|Boolean)$/.test(d.type))continue;
    }
    // multipart 的 JSON 子 part：既保留 part 本身，也展开其 DTO 字段（路径加 <partName>. 前缀）
    if(source==='RequestPart'&&!/^(String|byte\[\]|MultipartFile|List<MultipartFile>)/.test(d.type)){
      const partName=an?.match(/"([^"]+)"/)?.[1]||d.name;
      const inner=expand(idx,d.type);
      if(inner.length){
        out.push({name:partName,javaName:d.name,type:d.type,file:d.file,line:d.line,param:d.name,source,constraints:d.a,required:/required\s*=\s*false/.test(an)?'可选':'绑定必需'});
        out.push(...inner.map(f=>({...f,name:`${partName}.${f.name}`,param:d.name,source})));
        continue;
      }
    }
    const name=an?.match(/(?:\(\s*|\b(?:name|value)\s*=\s*)"([^"]+)"/)?.[1]||d.name;
    out.push({name,javaName:d.name,type:d.type,file:d.file,line:d.line,param:d.name,source,constraints:d.a,required:!an?'未查':/required\s*=\s*false|defaultValue|^Optional</.test(an+d.type)?'可选':'绑定必需'});
  }return out;
}
export function graph(root,idx){
  const out=[];
  function visit(m,bindings,depth){
    if(depth>5||out.length>=90||out.some(s=>s.file===m.file&&s.line===m.line&&JSON.stringify(s.bindings)===JSON.stringify(bindings)))return;
    out.push({...m,bindings,depth});
    // Collect locally derived bindings in the method body (for example loop or conversion variables).
    const derived={...bindings};
    for(const l of m.body.split('\n')){
      // for (ItemType itemVar : src.getList()) -> 绑定 itemVar -> `${orig}:${listProp}[]`
      const forM=l.match(/for\s*\(\s*(?:final\s+)?[\w.<>?,\s]+\s+(\w+)\s*:\s*(\w+)\s*\.\s*(?:get([A-Z]\w*)|(\w+))\s*\(\s*\)/);
      if(forM&&derived[forM[2]]){
        const listProp=forM[3]?forM[3][0].toLowerCase()+forM[3].slice(1):forM[4];
        derived[forM[1]]=`${derived[forM[2]]}|${listProp}[]`;
      }
      // Type localVar = helper(trackedParam, ...) / bind(body, "") / parse(...)
      const locM=l.match(/^\s*(?:final\s+)?(?:var|[A-Z][\w<>?,\s]*)\s+([a-z_]\w*)\s*=\s*([^;]+);/);
      if(locM&&!derived[locM[1]]){
        // JsonNode raw = body.raw(); / JsonNode n = body == null ? X : body.raw(); 等取原文树的局部变量
        for(const [p,orig] of Object.entries(bindings)){
          if(new RegExp(`\\b${p}\\s*\\.\\s*raw\\s*\\(\\s*\\)`).test(locM[2])){derived[locM[1]]=orig;break;}
          if(new RegExp(`\\b(?:bind|parse|parseSingleEvent|parseRetry|from|toRequest|convert|treeToValue|readValue)\\s*\\([^;]*\\b${p}\\b`).test(locM[2])){derived[locM[1]]=orig;break;}
        }
      }
    }
    for(const hit of m.body.matchAll(/\b(?:(\w+)\s*\.\s*)?(\w+)\s*\(/g)){
      const [,varName,method]=hit;
      const target=!varName||varName==='this'?m.owner:one(idx,m.types[varName]||varName);
      if(!target||!target.methods.some(x=>x.handler===method))continue;
      let end=hit.index+hit[0].length,d=1;
      for(;end<m.body.length&&d;end++){if(m.body[end]==='(')d++;if(m.body[end]===')')d--;}
      const args=splitArgs(m.body.slice(hit.index+hit[0].length,end-1));
      const choices=target.methods.filter(x=>x.handler===method&&x.params.length===args.length);
      if(choices.length!==1)continue;
      const b={};args.forEach((v,i)=>{
        // 允许 body / body.raw() / body.raw().deepCopy() / (JsonNode) x 等不改变载荷的包装
        const core=v.trim().replace(/^\(?[A-Z][\w.<>]*\)\s*/,'').replace(/(?:\.\w+\(\))+$/,'');
        for(const [p,original] of Object.entries(derived)){
          if(core===p)b[choices[0].params[i].name]=original;
        }
        // 支持把单个字段直接拆成实参传入子方法：service.save(tenantId, request.getName(), ...)
        const gm=v.trim().match(/^(\w+)\.(?:get([A-Z]\w*)|is([A-Z]\w*)|(\w+))\(\)$/);
        if(gm&&derived[gm[1]]){
          const prop=gm[2]?gm[2][0].toLowerCase()+gm[2].slice(1):(gm[3]?gm[3][0].toLowerCase()+gm[3].slice(1):gm[4]);
          if(!b[choices[0].params[i].name])b[choices[0].params[i].name]=`${derived[gm[1]]}.${prop}`;
        }
      });
      if(Object.keys(b).length||depth===0)visit(choices[0],b,depth+1);
    }
  }
  visit(root,Object.fromEntries(root.params.map(x=>[x.name,x.name])),0);return out;
}
const patterns = API_CONFIG.dynamicRoutes || {};
const routeDtoTypes = API_CONFIG.dynamicRouteDtoTypes || {};
function dynamic(ep,idx,steps){
  const route=ep.path,param=ep.bodyParam;
  const manual=patterns[route]||[];
  // 补充阅读的方法：把其 JsonNode / raw 载荷形参绑定到本端点的请求体参数名，使字段追踪可以继续
  const bindRaw=(m)=>Object.fromEntries(m.params.filter(p=>/JsonNode|ObjectNode/.test(p.type)).map(p=>[p.name,param]));
  for(const id of manual){const [c,h]=id.split('.');for(const m of one(idx,c)?.methods||[]){
    if(m.handler!==h)continue;
    const existing=steps.find(x=>x.file===m.file&&x.line===m.line);
    if(existing){if(existing.bindings&&!Object.keys(existing.bindings).length)existing.bindings=bindRaw(m);continue;}
    steps.push({...m,bindings:bindRaw(m),depth:1,manual:true});
  }}
  // 图遍历到达但未带绑定的服务方法（载荷经未被识别的包装传入）：按 JsonNode 形参兜底绑定
  for(const s of steps){
    if(s.depth===0||s.manual||(s.bindings&&Object.keys(s.bindings).length))continue;
    const rawBound=bindRaw(s);
    if(Object.keys(rawBound).length)s.bindings=rawBound;
  }
  const add=f=>{if(!ep.fields.some(x=>x.name===f.name))ep.fields.push({...f,param,source:'动态体候选',required:'未查',javaName:f.name});};
  for(const type of [ep.schema?.request?.type,...(routeDtoTypes[route]||[])].filter(Boolean)){
    for(const field of expand(idx,type))if(field.name!=='raw')add(field);
    const dto=one(idx,type);if(dto)for(const m of dto.methods){
      for(const hit of m.body.matchAll(/\b(?:legacyText|optionalText|field|text|optional|has|value|node)\("(\w+)"/g))add({name:hit[1],type:'JSON → '+m.responseType,constraints:[m.handler+' 读取'],file:m.file,line:m.line+m.body.slice(0,hit.index).split('\n').length-1});
      steps.push({...m,bindings:{},depth:1,manual:true});
    }
  }
  for(const s of steps){
    if(s.depth>1)continue;
    for(const [i,l] of s.body.split('\n').entries())for(const hit of l.matchAll(/(?:\b(?:body|raw|input|node|root|request|json|doc|payload|event|obj|data|req)(?:\.raw\(\))?\.(?:get|path|has|hasNonNull|containsKey)\(|\b\w+\(\s*(?:raw|body|node|root|input|doc|json|payload|req)\s*,\s*)"([a-z]\w*)"/g))add({name:hit[1],type:'JSON',constraints:['静态键，层级待核'],file:s.file,line:s.line+i});
  }
}
const PAGINATION_RE = /^(?:page|pageNum|pageNo|pageSize|size|limit|offset|cursor|sort|sortBy|sortOrder|orderBy|direction)$/;
const SCALAR_SOURCES = new Set(['RequestParam', 'query', 'PathVariable', 'RequestHeader', 'CookieValue']);
const PURE_CALLS = /^(?:trim|strip|toUpperCase|toLowerCase|normalize|canonicalize|toString|asText|asLong|asInt|asDouble|decimalValue|intValue|longValue|intern|valueOf|parseBoolean|parseInt|parseLong|parseDecimal|requireText|optionalText|legacyText|text|firstText|of|abs|negate|min|max|requireNonNull|requireId|requireTemplateId|requireMetricId)$/;

// 判断赋值右值是否是「仅对本字段做无状态标量转换」得到的同名值，避免把整对象/集合查询结果或业务计算变量当作本字段别名
function isPureScalarDerivation(rhs, fieldAccessRe, aliases, key) {
  const stripped = rhs.replace(/"(?:\\.|[^"\\])*"/g, '""').trim();
  const hasFieldRef = fieldAccessRe.some((re) => re.test(rhs) || re.test(stripped));
  const hasAliasRef = [...aliases].some((a) => new RegExp(`\\b${a}\\b`).test(stripped));
  if (!hasFieldRef && !hasAliasRef) return false;
  const calls = [...stripped.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1]);
  if (calls.some((c) => !PURE_CALLS.test(c) && !/^(get|is)[A-Z]/.test(c) && c !== key)) return false;
  return true;
}

export function trace(f,steps,idx){
  const uses=[],writes=[],service=[],checks=[],changes=[];
  const key=f.javaName||f.name;
  if(!/^\w+$/.test(key))return {grade:'C',uses,service,checks,changes,writes};
  // multipart JSON part 展开的字段名带 `<partName>.` 前缀，且 partName 常与 Java 形参同名：剥离后按相对路径追踪
  const relName=f.param&&f.name.startsWith(`${f.param}.`)?f.name.slice(f.param.length+1):f.name;
  const parts=relName.split('.');
  const isNested=parts.length>1;
  // 嵌套路径前缀：如 items[].itemId -> parentTag="items[]"；nestedObj.code -> parentTag="nestedObj"
  const parentTag=isNested?parts.slice(0,-1).join('|'):'';
  const camelToSnake=(s)=>s.replace(/([A-Z])/g,'_$1').toLowerCase();
  const findCol=(entity,prop)=>{
    const table=idx.entities[entity];if(!table)return null;
    const model=idx.tables.get(table);if(!model)return null;
    const col=camelToSnake(prop);
    if(!model.columns.some(x=>x.name===col))return null;
    const attr=one({...idx,types:idx.types||{}},entity)?.fields.find(x=>x.name===prop);
    if(attr?.a.some(a=>a.includes('exist = false')||(a.startsWith('@TableField(')&&a.includes('"')&&!a.includes('"'+col+'"'))))return null;
    return {table,col,model};
  };

  for(const s of steps){
    // 解析本步里代表该字段所属容器对象的变量（容器变量）或直接代表该字段标量值的变量（标量变量）
    const containerNames=[];
    const directScalarNames=[];
    const bindings=s.bindings||{};
    if(!s.bindings&&s.args){
      if(!isNested)containerNames.push(...s.args);
    }else{
      const wantContainer=isNested?`${f.param}|${parentTag}`:f.param;
      const wantScalar=`${f.param}.${relName}`;
      for(const [k,v] of Object.entries(bindings)){
        if(v===wantContainer)containerNames.push(k);
        else if(v===wantScalar)directScalarNames.push(k);
      }
    }
    const lines=s.body.split('\n');
    // 本方法内局部循环变量解包
    if(isNested&&parts.length===2&&parts[0].endsWith('[]')){
      const listProp=parts[0].slice(0,-2);
      const rootVars=Object.entries(bindings).filter(([,v])=>v===f.param).map(([k])=>k);
      if(rootVars.length){
        const forRe=new RegExp(`for\\s*\\(\\s*(?:final\\s+)?[\\w.<>?,\\s]+\\s+(\\w+)\\s*:\\s*(?:${rootVars.join('|')})\\s*\\.\\s*(?:get${upper(listProp)}|${listProp})\\s*\\(\\s*\\)`);
        for(const l of lines){const fm=forRe.exec(l);if(fm&&!containerNames.includes(fm[1]))containerNames.push(fm[1]);}
      }
    }
    // 本方法内局部 bind/parse 转换变量
    if(!isNested&&containerNames.length){
      const bindRe=new RegExp(`^\\s*(?:final\\s+)?(?:var|[A-Z][\\w<>?,\\s]*)\\s+([a-z_]\\w*)\\s*=\\s*[^;]*?(?:\\b(?:bind|parse|parseSingleEvent|parseRetry|from|toRequest|convert|treeToValue|readValue|copy)\\s*\\([^;]*\\b(?:${containerNames.join('|')})\\b|\\b(?:${containerNames.join('|')})\\s*\\.\\s*raw\\s*\\(\\s*\\))`);
      for(const l of lines){const bm=bindRe.exec(l);if(bm&&!containerNames.includes(bm[1]))containerNames.push(bm[1]);}
    }

    const scalar=(!isNested&&f.param===key&&SCALAR_SOURCES.has(f.source));
    if(!containerNames.length&&!directScalarNames.length&&!s.manual)continue;

    const re=containerNames.length?new RegExp(`\\b(?:${containerNames.join('|')})${scalar?'\\b':`\\s*\\.\\s*(?:get${upper(key)}|is${upper(key)}|${key})\\s*\\(`}`):null;
    const scalarRe=directScalarNames.length?new RegExp(`\\b(?:${directScalarNames.join('|')})\\b`):null;
    const json=!isNested?new RegExp(`(?:\\b(?:raw|body|input|node|root|doc|req|json)\\.(?:get|path|has|hasNonNull)\\(|\\b(?:text|legacyText|optionalText|field|part|optional|has)\\([^)]*)"${key}"`):null;
    const fieldAccessRe=[re,scalarRe,json].filter(Boolean);

    // 局部别名传播：仅允许纯标量转换；被重新赋值的同名别名立即失效（防止 switch 分支/顺序分支互相污染）
    const aliases=new Set(scalar?containerNames:directScalarNames);
    const entityVars=new Map();
    for(const l of lines){
      for(const em of l.matchAll(/\b([A-Z]\w*)\s+([a-z_]\w*)\s*=/g))if(idx.entities[em[1]])entityVars.set(em[2],em[1]);
      for(const em of l.matchAll(/\bvar\s+([a-z_]\w*)\s*=\s*new\s+([A-Z]\w*)\(/g))if(idx.entities[em[2]])entityVars.set(em[1],em[2]);
    }
    const hasKafka=/kafka|KafkaEventPublisher|OutboxWriter|NotificationPublisher|publishEvent|publishChange|outbox/i.test(s.body);

    for(const [i,l] of lines.entries()){
      // 先处理别名变量的重新赋值：若本行给已有别名重新赋值，且右值不来自本字段，则别名失效
      const assign=l.match(/^\s*(?:final\s+)?(?:(?:var|String|int|long|boolean|Integer|Long|BigDecimal|LocalDate|LocalDateTime|OffsetDateTime|Double|double|float|Float)\s+)?([a-z_]\w*)\s*=\s*([^;]+);/);
      let rebound=false;
      if(assign&&aliases.has(assign[1])){
        const rhs=assign[2];
        if(!isPureScalarDerivation(rhs,fieldAccessRe,aliases,key)){aliases.delete(assign[1]);rebound=true;}
      }
      // 同名字段的局部变量（var name = businessNames.prepareCreate(..., request.getName())）允许作为该字段的派生别名
      let sameName=false;
      if(!scalar&&containerNames.length){
        const sameNameAssign=l.match(new RegExp(`^\\s*(?:final\\s+)?(?:var|[A-Z][\\w<>?,\\s]*|int|long|boolean)\\s+(${key})\\s*=.*\\b(?:${containerNames.join('|')})\\b`));
        if(sameNameAssign){aliases.add(sameNameAssign[1]);sameName=true;rebound=false;}
      }
      const direct=!!((re&&re.test(l))||(scalarRe&&scalarRe.test(l)));
      const dynHit=!!(f.source==='动态体候选'&&json&&json.test(l));
      let viaAlias=false;
      if(!direct&&!dynHit&&aliases.size){
        for(const a of aliases){if(new RegExp(`\\b${a}\\b`).test(l)){viaAlias=true;break;}}
      }
      if(!direct&&!dynHit&&!viaAlias)continue;
      const loc=`${path.basename(s.file)}:${s.line+i}`;
      const calls=uniq([...l.matchAll(/\b(\w+)\s*\(/g)].map(x=>x[1]).filter(x=>!['if','return','for','while','switch','catch'].includes(x)));
      const use=`${s.handler} → ${calls.join('/')||'取参'} @${loc}`;
      uses.push(use);if(s.depth)service.push(use);
      if(/throw |if\s*\(|valid|reject|require|check|missing|isBlank|isEmpty/i.test(l))checks.push(use);
      if(/trim|strip|Case\(|normalize|canonical|parse|convert|valueOf|as(Text|Long|Int|Decimal)|toJson|encrypt|hash|mask|resolve/i.test(l))changes.push(use);

      // 仅当右值是纯标量派生时才登记新别名
      if(assign&&(direct||dynHit)&&!aliases.has(assign[1])&&aliases.size<4&&!rebound&&!sameName){
        const rhs=assign[2];
        if(isPureScalarDerivation(rhs,fieldAccessRe,aliases,key))aliases.add(assign[1]);
      }

      // 落点 1：Entity setter + 同方法内 mapper.insert/updateById/update/save
      const set=l.match(/\b([a-z_]\w*)\.set([A-Z]\w*)\s*\(([^;]+)\)\s*;/);
      if(set){
        const [,variable,capProp,rhs]=set;
        const prop=capProp[0].toLowerCase()+capProp.slice(1);
        // 避免三元条件里的开关字段（如 "fixed_date".equals(validityType) ? request.getFixedMonth() : null）抢占目标列
        const rhsCheck=rhs.includes('?')&&new RegExp(`\\.(?:get${capProp}|is${capProp}|${prop})\\s*\\(`).test(rhs)&&prop!==key?'':rhs;
        const rhsRefsField=!!rhsCheck&&((re&&re.test(rhsCheck))||(scalarRe&&scalarRe.test(rhsCheck))||[...aliases].some(a=>new RegExp(`\\b${a}\\b`).test(rhsCheck))||(dynHit&&json.test(rhsCheck)));
        const entity=entityVars.get(variable);
        if(rhsRefsField&&entity){
          const found=findCol(entity,prop);
          if(found){
            const {table,col,model}=found;
            for(let j=i+1;j<lines.length;j++){
              if(new RegExp(`\\b${variable}(?:\\s*=|\\.set${capProp}\\()`).test(lines[j]))break;
              const op=new RegExp(`\\b(\\w+)\\.(insert|updateById|update|save|saveOrUpdate)\\(\\s*${variable}\\b`).exec(lines[j]);
              if(op){
                const varType=s.types[op[1]];
                const mapperEntity=varType?idx.mappers[varType]:null;
                if(mapperEntity===entity||(!mapperEntity&&/save|saveOrUpdate/.test(op[2]))){
                  writes.push(`DB写入 ${table}.${col} ← ${variable}.set${capProp} @${loc} → ${op[1]}.${op[2]} @${path.basename(s.file)}:${s.line+j}；触发器：${model.triggers.map(t=>t.name).join('/')||'无'}`);
                  break;
                }
              }
            }
          }
        }
      }

      // 落点 2：LambdaUpdateWrapper.set / LambdaQueryWrapper.eq/in/like/ge/le（只看值参数，跳过 3 参写法的首参布尔条件）
      for(const lw of l.matchAll(/\.(set|eq|ne|in|like|likeLeft|likeRight|ge|gt|le|lt)\s*\(/g)){
        const op=lw[1], startP=lw.index+lw[0].length-1;
        let endP=startP+1, depthP=1;
        for(;endP<l.length&&depthP;endP++){if(l[endP]==='(')depthP++;else if(l[endP]===')')depthP--;}
        const partsLw=splitArgs(l.slice(startP+1,endP-1));
        const colIdx=partsLw.findIndex(p=>/\b[A-Z]\w*::(?:get|is)[A-Z]\w*\b/.test(p));
        if(colIdx<0||colIdx+1>=partsLw.length)continue;
        const valArg=partsLw[colIdx+1];
        const argRefsField=(re&&re.test(valArg))||(scalarRe&&scalarRe.test(valArg))||[...aliases].some(a=>new RegExp(`\\b${a}\\b`).test(valArg));
        if(!argRefsField)continue;
        const em=partsLw[colIdx].match(/\b([A-Z]\w*)::(?:get|is)([A-Z]\w*)\b/);
        if(!em)continue;
        const [,entity,capProp]=em;
        const prop=capProp[0].toLowerCase()+capProp.slice(1);
        const found=findCol(entity,prop);
        if(found){
          const kind=op==='set'?'DB更新':'DB查询条件';
          writes.push(`${kind} ${found.table}.${found.col} ← .${op}(${entity}::get${capProp}) @${loc}`);
        }
      }

      // 落点 3：Kafka / Outbox 载荷写入 payload.put("k", ...)
      if(hasKafka){
        const put=l.match(/\b(?:payload|event|body|msg|message|data)\.put\s*\(\s*"(\w+)"\s*,([^;]+)\)/);
        if(put){
          const putRhs=put[2];
          const putRefs=(re&&re.test(putRhs))||(scalarRe&&scalarRe.test(putRhs))||[...aliases].some(a=>new RegExp(`\\b${a}\\b`).test(putRhs));
          if(putRefs)writes.push(`消息/出箱载荷 .put("${put[1]}") @${loc}`);
        }
      }
    }
  }
  // 落点 4：仅查询参数中的分页/排序控制参数（绝不误判 POST body 里的 sortOrder 等业务字段）
  if(!writes.length&&(f.source==='RequestParam'||f.source==='query')&&PAGINATION_RE.test(key)&&uses.length){
    writes.push(`分页/排序控制参数（不落库，${uses[0]}）`);
  }
  return {grade:writes.length?'A':uses.length?'B':'C',uses:uniq(uses),service:uniq(service),checks:uniq(checks),changes:uniq(changes),writes:uniq(writes)};
}
function resolveAuth(repo,method,url,annotations){
  for(const rule of API_CONFIG.authRules||[]){
    if(ruleMatches(rule,{repo,method,url}))return rule.label||'已配置鉴权规则';
  }
  const auth=annotations.filter(a=>/^@(PreAuthorize|Secured|RolesAllowed|RequiresPermissions|RequiresRoles|PermitAll)\b/.test(a)).map(a=>a.replace(/\s+/g,' ').trim());
  if(auth.length)return auth[auth.length-1];
  return '未配置鉴权规则（scan.api.authRules）';
}

function resolveIdempotency(repo,method,url,annotations,fields){
  if(method==='GET'||method==='HEAD'||method==='OPTIONS')return '只读幂等（GET）';
  for(const rule of API_CONFIG.idempotencyRules||[]){
    if(ruleMatches(rule,{repo,method,url}))return rule.label||'已配置幂等规则';
  }
  const ann=annotations.find(a=>/^@Idempoten/i.test(a));
  if(ann)return ann.replace(/\s+/g,' ').trim();
  const hasIdempHeader=fields.some(f=>f.source==='RequestHeader'&&/idempotency/i.test(f.name));
  const keys=API_CONFIG.idempotencyBusinessKeys||['requestId','eventId','idempotencyKey','batchId'];
  const bizKey=fields.map(f=>f.name).filter(n=>keys.includes(n));
  if(hasIdempHeader)return `请求头 X-Idempotency-Key${bizKey.length?` + 业务键 ${uniq(bizKey).join('/')}`:''}`;
  return bizKey.length?`写接口（业务键 ${uniq(bizKey).join('/')}，未配置幂等规则）`:'写接口（未配置幂等规则）';
}

export function collect(dir,repo,tables,options={}){
  const root=path.join(dir,repo);
  const api=options.api===true||(options.api===undefined&&REPOS[repo]?.api===true);
  const idx=index(root);idx.tables=tables;
  const contractsDir=options.contractsDir
    ?(path.isAbsolute(options.contractsDir)?options.contractsDir:path.join(root,options.contractsDir))
    :path.join(root,'src/test/resources/contracts');
  const loadJson=name=>api&&fs.existsSync(path.join(contractsDir,name))?readJson(path.join(contractsDir,name)):null;
  const surface=loadJson('api-surface.json')?.routes||[];
  const schemas=loadJson('api-fields.json')?.routes||[];
  const fieldsPath=path.join(contractsDir,'api-fields.json');
  const apiFieldsLines=api&&fs.existsSync(fieldsPath)?readText(fieldsPath).split('\n'):[];
  const undocumentedPattern=API_CONFIG.undocumentedPathPattern;
  const isUndocumented=url=>{try{return undocumentedPattern?new RegExp(undocumentedPattern).test(url):false;}catch{return false;}};
  const endpoints=[];
  for(const c of idx.classes.filter(x=>x.a.some(a=>/^@(RestController|Controller)\b/.test(a)))){
    const dict={...idx.constants,...c.consts};const base=mappings(c.a.find(x=>x.startsWith('@RequestMapping'))||'',dict);
    for(const m of c.methods){
      const map=m.a.find(a=>/^@(Get|Post|Put|Delete|Patch)Mapping/.test(a));if(!map)continue;
      const method=map.slice(1,map.indexOf('Mapping')).toUpperCase();
      for(const prefix of base)for(const suffix of mappings(map,dict)){
        const url=('/'+prefix+'/'+suffix).replace(/\/+/g,'/').replace(/\/$/,'')||'/';
        const schema=schemas.find(x=>x.path===url&&x.method===method);
        const surf=surface.find(x=>x.path===url&&x.method===method);
        const body=m.params.find(x=>x.a.some(y=>y.startsWith('@RequestBody')));
        const fields=inputs(idx,m);
        const annotations=[...c.a,...m.a];
        const ep={
          repo,method,path:url,file:c.file,line:m.line,handler:m.handler,className:c.name,
          documented:surf?!!surf.documented:!isUndocumented(url),
          surfaceNote:surf?.note||'',
          annotations,parameters:m.params,bodyParam:body?.name,fields,responseType:m.responseType,schema,
        };
        const schemaLine=api?apiFieldsLines.findIndex(l=>l.includes('"'+url+'"'))+1:0;
        for(const [source,list] of [['query',schema?.params||[]],['RequestBody',flatten(schema?.request?.fields)]])for(const x of list){
          if(!fields.some(y=>y.name===x.name))fields.push({name:x.name,javaName:(x.javaName||x.name.split('.').pop().replace(/\[\]$/,'')),param:source==='query'?x.name:body?.name,source,type:x.type,required:x.optional?'可选':'清单未标可选',constraints:[x.source||'api-fields.json'],file:'api-fields.json',line:schemaLine});
        }
        const steps=graph(m,idx);
        if(schema?.request?.partial)dynamic(ep,idx,steps);
        // 去重字段（优先保留显式声明项），动态体已抽出真实键时移除占位 raw
        const dedup=[];const seenNames=new Set();
        const hasRealDyn=ep.fields.some(x=>x.source==='动态体候选'&&x.name!=='raw');
        for(const f of ep.fields){
          if(hasRealDyn&&f.name==='raw')continue;
          if(seenNames.has(f.name))continue;
          seenNames.add(f.name);dedup.push(f);
        }
        ep.fields=dedup;
        ep.auth=resolveAuth(repo,method,url,annotations);
        ep.idempotency=resolveIdempotency(repo,method,url,annotations,ep.fields);
        ep.calls=steps.map(s=>`${s.owner.name}.${s.handler} @${s.file}:${s.line}${s.manual?'（补充阅读）':''}`);
        ep.errors=uniq(steps.flatMap(s=>[...s.body.matchAll(/\b(?:ApiErrorCode|ErrorCode|BusinessErrorCode)\.(\w+)/g)].map(x=>`${x[1]} @${path.basename(s.file)}:${s.line+s.body.slice(0,x.index).split('\n').length-1}`)));
        ep.response=schema?.response?flatten(schema.response.fields).map(x=>`${x.name}:${x.type}`):expand(idx,m.responseType.replace(/^(?:ApiResponse|ResponseEntity)<(.+)>$/,'$1')).map(x=>`${x.name}:${x.type}`);
        for(const f of ep.fields)Object.assign(f,trace(f,steps,idx));
        endpoints.push(ep);
      }
    }
  }
  return endpoints.sort((a,b)=>a.path.localeCompare(b.path)||a.method.localeCompare(b.method));
}
