// Main-only, server-to-server staff booking link delivery. No customer broadcast.
// The Render bot calls this when staff send the booking draft and Botcake's own
// page keyword did not answer. It sends Botcake's booking flow (the "Magpa-Book na"
// button); if the flow cannot be sent, the plain link message as before.
const PAGE="102622881557025";
const BOOKING_FLOW=454645310;
const response=(status:number,data:unknown)=>new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
function constantEqual(a:string,b:string){if(a.length!==b.length)return false;let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);return diff===0;}
const safeMsg=(j:any)=>[j?.message,j?.error,j?.error?.message,j?.data?.message].filter(v=>typeof v==="string").join(" ").replace(/[0-9]{6,}/g,"#").slice(0,200);
Deno.serve(async req=>{
  if(req.method!=="POST")return response(405,{ok:false,error:"method"});
  const serverKey=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||"";
  if(!serverKey||!constantEqual(req.headers.get("Authorization")||"", "Bearer "+serverKey))return response(401,{ok:false,error:"unauthorized"});
  let body:any;try{body=await req.json();}catch{return response(400,{ok:false,error:"bad_request"});}
  const psid=typeof body?.psid==="string"?body.psid:"";
  if(body?.page_id!==PAGE||!/^\d{5,30}$/.test(psid)||body?.purpose!=="staff_booking_link")return response(400,{ok:false,error:"invalid_request"});
  const key=Deno.env.get("BOTCAKE_API_KEY")||"";
  if(!key)return response(503,{ok:false,error:"not_configured"});
  const base="https://botcake.io/api/public_api/v1/pages/"+PAGE+"/";
  const post=async(path:string,payload:unknown)=>{try{const r=await fetch(base+path,{method:"POST",headers:{"access-token":key,"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)});const j=await r.json().catch(()=>null);return {status:r.status,ok:r.ok&&j?.success===true,msg:safeMsg(j)};}catch{return {status:0,ok:false,msg:"transport"};}};
  // 1) Botcake's booking flow, the same one the page keyword runs.
  if(body?.format!=="plain"){
    const f=await post("flows/send_flow",{psid,flow_id:BOOKING_FLOW});
    if(f.ok){console.info("staff_booking_link flow accepted");return response(200,{ok:true,sent:true,format:"flow"});}
    console.warn("staff_booking_link flow status="+f.status+" msg="+f.msg);
    if(body?.format==="flow")return response(502,{ok:false,error:"delivery_not_verified",provider_status:f.status,msg:f.msg});
  }
  // 2) Plain link message (the shape that passed the 8:45 AM end-to-end test).
  const link="https://jmagscutomerform.netlify.app/?ref=bc_"+psid;
  const p=await post("flows/send_content",{psid,data:{version:"v2",content:{messages:[{type:"text",text:"👇 Booking link po ninyo: "+link}]}}});
  if(p.ok){console.info("staff_booking_link plain accepted");return response(200,{ok:true,sent:true,format:"plain"});}
  console.warn("staff_booking_link plain status="+p.status+" msg="+p.msg);
  return response(502,{ok:false,error:"delivery_not_verified",provider_status:p.status,msg:p.msg});
});
