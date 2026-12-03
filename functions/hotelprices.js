/* Travellers 1969 — hotel live prices via DataForSEO (Google Hotels). v302
   Secrets (never in the app): DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD  (set with: firebase functions:secrets:set ...)
   Firestore: hotelPriceCfg/main {monthlyLimit (USD, default 5), cacheHours (default 12)}
              hotelPriceUsage/YYYY-MM {spent, calls}     hotelPriceCache/<hash> {at, data}
   Nothing here touches bookings, locations or saved hotel prices. */
const admin=require('firebase-admin');
const fetch=require('node-fetch');
const crypto=require('crypto');
const BLOCK=0.004;                       // USD per block of 18 results / per hotel-info task (DataForSEO list price)
const DEF_LIMIT=5, DEF_TTL=12;
const db=()=>admin.firestore();
const mk=()=>new Date().toISOString().slice(0,7);
async function cfg(){const d=await db().doc('hotelPriceCfg/main').get(),o=d.exists?d.data():{};
  const lim=parseFloat(o.monthlyLimit),ttl=parseFloat(o.cacheHours);
  return {limit:isNaN(lim)?DEF_LIMIT:lim,ttl:isNaN(ttl)?DEF_TTL:ttl};}
async function usage(){const d=await db().doc('hotelPriceUsage/'+mk()).get();return d.exists?d.data():{spent:0,calls:0};}
async function addUsage(cost,kind){await db().doc('hotelPriceUsage/'+mk()).set({spent:admin.firestore.FieldValue.increment(cost||0),calls:admin.firestore.FieldValue.increment(1),['n_'+kind]:admin.firestore.FieldValue.increment(1)},{merge:true});}
async function dfs(path,body){
  if(!process.env.DATAFORSEO_LOGIN||!process.env.DATAFORSEO_PASSWORD)throw new Error('DataForSEO keys are not set yet (see the setup steps)');
  const auth=Buffer.from(process.env.DATAFORSEO_LOGIN+':'+process.env.DATAFORSEO_PASSWORD).toString('base64');
  const r=await fetch('https://api.dataforseo.com/v3/'+path,{method:'POST',headers:{Authorization:'Basic '+auth,'Content-Type':'application/json'},body:JSON.stringify([body])});
  const j=await r.json().catch(()=>null);
  if(!j)throw new Error('DataForSEO answered with something unreadable (HTTP '+r.status+')');
  if(j.status_code&&j.status_code!==20000)throw new Error('DataForSEO: '+(j.status_message||j.status_code));
  const t=(j.tasks||[])[0];
  if(!t)throw new Error('DataForSEO returned no task');
  if(t.status_code!==20000)throw new Error('DataForSEO: '+(t.status_message||t.status_code)+(t.cost?'':''));
  return {cost:+(j.cost||t.cost||0),result:(t.result||[])[0]||{}};}
function checkDates(a,b){const re=/^\d{4}-\d{2}-\d{2}$/;if(!re.test(a)||!re.test(b))throw new Error('Bad dates');
  const A=new Date(a+'T12:00:00Z'),B=new Date(b+'T12:00:00Z'),n=Math.round((B-A)/864e5);
  if(n<1)throw new Error('Check-out must be after check-in');if(n>30)throw new Error('Google Hotels allows 30 nights at most');
  const today=new Date().toISOString().slice(0,10);if(a<today)throw new Error('Check-in is in the past');return n;}
function compactItem(i){const p=i.prices||{},rv=i.reviews||{},lc=i.location||{};
  return {id:i.hotel_identifier,t:i.title,lat:lc.latitude,lng:lc.longitude,pr:(p.price!=null?p.price:null),pw:(p.price_without_discount!=null?p.price_without_discount:null),cur:p.currency||'USD',v:p.visitors||null,rv:rv.value||null,rn:rv.votes_count||0,st:i.stars||null,ad:!!i.is_paid};}
async function cached(key,ttlH,force){if(force)return null;const d=await db().doc('hotelPriceCache/'+key).get();if(!d.exists)return null;const o=d.data();
  if(Date.now()-(o.at||0)>ttlH*3600e3)return null;try{return JSON.parse(o.data);}catch(e){return null;}}
async function putCache(key,obj){await db().doc('hotelPriceCache/'+key).set({at:Date.now(),data:JSON.stringify(obj)});}
exports.run=async function(d){
  const act=d.action||'search',c=await cfg(),u=await usage(),month=mk();
  const meta=()=>({month,spent:Math.round(((u.spent||0))*10000)/10000,limit:c.limit,calls:u.calls||0});
  if(act==='usage')return Object.assign({success:true},meta());
  const lat=parseFloat(d.lat),lng=parseFloat(d.lng);if(isNaN(lat)||isNaN(lng))return {success:false,message:'No coordinates'};
  const nights=checkDates(d.checkIn,d.checkOut),adults=Math.max(1,Math.min(6,parseInt(d.adults,10)||2));
  const base={language_code:'en',location_coordinate:lat.toFixed(5)+','+lng.toFixed(5),check_in:d.checkIn,check_out:d.checkOut,currency:'USD',adults:adults};
  let path,body,est,key;
  if(act==='search'||act==='single'){
    const depth=act==='single'?18:Math.max(18,Math.min(140,parseInt(d.depth,10)||36));
    body=Object.assign({},base,{depth:depth});if(act==='single'&&d.keyword)body.keyword=String(d.keyword).slice(0,200);
    path='business_data/google/hotel_searches/live';est=Math.ceil(depth/18)*BLOCK;
    key=crypto.createHash('sha1').update(JSON.stringify([act,lat.toFixed(3),lng.toFixed(3),d.checkIn,d.checkOut,adults,depth,body.keyword||''])).digest('hex');
  }else if(act==='info'){
    if(!d.hotelId)return {success:false,message:'No hotel id'};
    body=Object.assign({},base,{hotel_identifier:String(d.hotelId)});path='business_data/google/hotel_info/live/advanced';est=BLOCK;
    key=crypto.createHash('sha1').update(JSON.stringify(['info',d.hotelId,d.checkIn,d.checkOut,adults])).digest('hex');
  }else return {success:false,message:'Unknown action'};
  const hit=await cached(key,c.ttl,!!d.force);
  if(hit)return Object.assign({success:true,cached:true,cost:0,nights},hit,meta());
  if((u.spent||0)+est>c.limit)return Object.assign({success:false,overLimit:true,message:'Monthly limit of $'+c.limit+' reached ($'+(u.spent||0).toFixed(3)+' spent)'},meta());
  const r=await dfs(path,body);
  await addUsage(r.cost||est,act);u.spent=(u.spent||0)+(r.cost||est);u.calls=(u.calls||0)+1;
  let out;
  if(act==='info'){const p=(r.result.prices)||{};
    out={at:Date.now(),id:r.result.hotel_identifier||d.hotelId,title:r.result.title||'',domain:r.result.domain||'',url:r.result.url||'',
      night:p.price!=null?p.price:null,cur:p.currency||'USD',
      providers:(p.items||[]).map(x=>({t:x.title,pr:x.price,dom:x.domain,url:x.url,off:!!x.official_site,ad:!!x.is_paid,fc:x.free_cancellation_until||null})),
      offers:(p.offers||[]).map(x=>({t:x.title,pr:x.price,url:x.url,fc:x.free_cancellation_until||null}))};
  }else{out={at:Date.now(),items:(r.result.items||[]).filter(i=>i.type==='hotel_search_item'||i.hotel_identifier).map(compactItem),checkUrl:r.result.check_url||''};}
  await putCache(key,out);
  return Object.assign({success:true,cached:false,cost:r.cost||est,nights},out,meta());
};
