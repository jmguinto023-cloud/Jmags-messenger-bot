// Botcake switches for the JMAG's Operations Desk (Main Page and Cavite).
// system "keywords": Botcake's API cannot set is_activated, so OFF saves each active
//   customer keyword's trigger words to public.botcake_keyword_backup and swaps them for a code
//   word no customer types; ON puts the saved words back.
// system "default_reply": Botcake's default (continuous) reply, published or not.
//   It changes ONLY is_published on the default reply; trigger words are never touched.
//   Staff (audience "page") keywords are never swapped: they work with the bot ON or OFF.
// action "detail": read-only, lists every keyword's settings and the default reply settings.
// The welcome message has no API switch in Botcake. Auth: x-run-key.
import {createClient} from "npm:@supabase/supabase-js@2.89.0";
const sb=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false}});
const out=(s:number,b:unknown)=>new Response(JSON.stringify(b),{status:s,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
const same=(a:string,b:string)=>{if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0;};
const PAGES:Record<string,{id:string,row:number,keys:string[]}>={
  main:{id:"102622881557025",row:1,keys:["BOTCAKE_API_KEY"]},
  cavite:{id:"1237499962773846",row:2,keys:["BOTCAKE_API_KEY_CAVITE"]},
};
const OFF_WORD="jmag-botcake-off-7f3k";
const TEST_ID=4896097; // Main Page keyword that is already inactive; selftest only
let KEY="",BASE="";
async function call(method:string,path:string,payload?:unknown){
  try{const r=await fetch(BASE+path,{method,headers:{"access-token":KEY,"Content-Type":"application/json"},body:payload===undefined?undefined:JSON.stringify(payload),signal:AbortSignal.timeout(12000)});
    const t=await r.text();let j:any=null;try{j=JSON.parse(t)}catch{}
    return {status:r.status,ok:r.ok&&j?.success===true,data:j?.data,json:j,msg:String(j?.message||j?.error||"").slice(0,300)};
  }catch{return {status:0,ok:false,data:null,json:null,msg:"transport"};}}
const phrasesOf=(k:any)=>Array.isArray(k?.phrases)?k.phrases.map((p:any)=>typeof p==="string"?p:(p?.text??p?.phrase??String(p))):[];
async function getKw(id:number){const r=await call("GET","keywords/"+id);return r.ok?r.data:null;}
async function setPhrases(id:number,flow_id:any,match_type:any,phrases:string[]){
  const r=await call("PUT","keywords/"+id,{phrases,flow_id,match_type});
  if(!r.ok)return {ok:false,msg:"HTTP "+r.status+" "+r.msg};
  const k=await getKw(id);const now=phrasesOf(k);
  const good=now.length===phrases.length&&phrases.every((p,i)=>now[i]===p);
  return {ok:good,msg:good?"":"saved but read-back differs"};
}
async function listKw(){const r=await call("GET","keywords");return r.ok&&Array.isArray(r.data)?r.data:null;}
async function getDr(){const r=await call("GET","default_reply");return r.ok&&r.json?.settings?{published:r.json.settings.is_published===true}:null;}
async function status(page:string){
  const P=PAGES[page];
  const {data:sw}=await sb.from("botcake_switch").select("enabled,updated_at,updated_by,last_error,dr_updated_at,dr_updated_by").eq("id",P.row).maybeSingle();
  const {count}=await sb.from("botcake_keyword_backup").select("keyword_id",{count:"exact",head:true}).eq("page",page);
  const [kws,dr]=await Promise.all([listKw(),getDr()]);
  const live=kws?kws.filter((k:any)=>k.is_activated!==false&&k.active!==false):[];
  const answering=kws?live.filter((k:any)=>!phrasesOf(k).includes(OFF_WORD)).length:null;
  return {ok:true,page,enabled:sw?.enabled??true,updated_at:sw?.updated_at,updated_by:sw?.updated_by,last_error:sw?.last_error||"",saved:count||0,answering,total:kws?kws.length:null,reachable:!!kws,
    default_reply:dr?{on:dr.published,updated_at:sw?.dr_updated_at||null,updated_by:sw?.dr_updated_by||null}:null};
}
const scrub=(o:any)=>o&&typeof o==="object"?Object.fromEntries(Object.entries(o).filter(([k])=>!/token|secret|key$/i.test(k))):o;
Deno.serve(async req=>{
  if(req.method!=="POST")return out(405,{ok:false});
  const {data:cfg}=await sb.from("sms_config").select("run_key").eq("id",1).maybeSingle();
  if(!cfg?.run_key||!same(req.headers.get("x-run-key")||"",cfg.run_key))return out(401,{ok:false});
  let body:any={};try{body=await req.json()}catch{}
  const page=body.page==="cavite"?"cavite":"main";const P=PAGES[page];
  const keyName=P.keys.find(n=>Deno.env.get(n))||"";KEY=keyName?Deno.env.get(keyName)!:"";
  if(!KEY)return out(503,{ok:false,page,error:"not_configured"});
  BASE="https://botcake.io/api/public_api/v1/pages/"+P.id+"/";
  const by=String(body.by||"Dashboard").slice(0,60);
  if(body.action==="status")return out(200,await status(page));
  if(body.action==="detail"){
    const r=await call("GET","keywords");const d=await call("GET","default_reply");
    const {data:bk}=await sb.from("botcake_keyword_backup").select("keyword_id,phrases,saved_at").eq("page",page);
    return out(200,{ok:r.ok,page,backup:bk||[],
      keywords:(Array.isArray(r.data)?r.data:[]).map((k:any)=>({...scrub(k),phrases_text:phrasesOf(k)})),
      default_reply:d.json?scrub(d.json.settings??d.json):d.msg});
  }
  if(body.action==="flowprobe"){ // fake customer id only: checks that send_flow exists, reaches nobody
    const r=await call("POST","flows/send_flow",{psid:"1000000001",flow_id:454645310});
    return out(200,{status:r.status,success:r.json?.success??null,msg:r.msg.replace(/[0-9]{6,}/g,"#")});
  }
  if(body.action==="selftest"&&page==="main"){
    const k=await getKw(TEST_ID);if(!k)return out(200,{ok:false,step:"read"});
    if(k.is_activated!==false&&k.active!==false)return out(200,{ok:false,step:"test keyword is active, refusing"});
    const orig=phrasesOf(k);
    const a=await setPhrases(TEST_ID,k.flow_id,k.match_type,[OFF_WORD]);
    const b=await setPhrases(TEST_ID,k.flow_id,k.match_type,orig);
    return out(200,{ok:a.ok&&b.ok,swap:a,restore:b,count:orig.length});
  }
  if(body.action==="set"&&body.system==="default_reply"){
    const on=body.on===true;
    const r=await call("POST","default_reply",{update:{is_published:on}});
    const dr=await getDr();const good=r.ok&&dr?.published===on;
    if(good)await sb.from("botcake_switch").update({dr_updated_at:new Date().toISOString(),dr_updated_by:by}).eq("id",P.row);
    return out(200,{...(await status(page)),ok:good,errors:good?[]:["default reply: "+(r.msg||("HTTP "+r.status))]});
  }
  if(body.action==="set"){
    const on=body.on===true;const errors:string[]=[];
    const kws=await listKw();if(!kws)return out(502,{ok:false,page,error:"botcake_unreachable"});
    if(!on){
      for(const k of kws){
        if(k.is_activated===false||k.active===false)continue;
        if(k.audience==="page")continue; // staff trigger words (booking form after the staff draft) always stay live
        const ph=phrasesOf(k);if(ph.includes(OFF_WORD))continue;
        const {error}=await sb.from("botcake_keyword_backup").upsert({keyword_id:k.id,page,flow_id:k.flow_id,match_type:k.match_type,phrases:ph,excluded_phrases:k.excluded_phrases??null,saved_at:new Date().toISOString()});
        if(error){errors.push(k.id+": backup failed");continue;}
        const r=await setPhrases(k.id,k.flow_id,k.match_type,[OFF_WORD]);if(!r.ok)errors.push(k.id+": "+r.msg);
      }
    }else{
      const {data:rows}=await sb.from("botcake_keyword_backup").select("*").eq("page",page);
      for(const b of rows||[]){
        const r=await setPhrases(Number(b.keyword_id),b.flow_id,b.match_type,b.phrases);
        if(r.ok)await sb.from("botcake_keyword_backup").delete().eq("keyword_id",b.keyword_id);else errors.push(b.keyword_id+": "+r.msg);
      }
    }
    await sb.from("botcake_switch").update({enabled:errors.length?!on:on,updated_at:new Date().toISOString(),updated_by:by,last_error:errors.join("; ").slice(0,500)||null}).eq("id",P.row);
    return out(200,{...(await status(page)),ok:!errors.length,errors});
  }
  return out(400,{ok:false,error:"unknown_action"});
});
