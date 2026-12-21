require('dotenv').config();
const fs=require('fs'),{Pool}=require('pg'),bcrypt=require('bcryptjs');
const [,,cmd,arg]=process.argv;
const slug=s=>String(s).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
(async()=>{
 if(cmd==='hash'){if(!arg)throw new Error('usage: npm run hash -- "password"');console.log(await bcrypt.hash(arg,12));return}
 if(cmd==='stock'){ // downloads one ready-made photo per dish in seed-menu.json into web/stock/ (free Pexels API key needed)
  const K=process.env.PEXELS_KEY;if(!K)throw new Error('Set PEXELS_KEY in .env (free key: https://www.pexels.com/api/)');
  fs.mkdirSync('web/stock',{recursive:true});
  for(const m of JSON.parse(fs.readFileSync('seed-menu.json','utf8'))){
   const f='web/stock/'+slug(m.name)+'.jpg';if(fs.existsSync(f)){console.log('have',m.name);continue}
   const r=await(await fetch('https://api.pexels.com/v1/search?per_page=1&query='+encodeURIComponent(m.name+' food'),{headers:{Authorization:K}})).json();
   const u=r.photos&&r.photos[0]&&r.photos[0].src.medium;
   if(!u){console.log('no photo found:',m.name);continue}
   fs.writeFileSync(f,Buffer.from(await(await fetch(u)).arrayBuffer()));console.log('saved',m.name)}
  console.log('Done. Open web/stock/ and delete any photo that does not look right (the dish then falls back to artwork).');return}
 const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.PGSSL==='true'?{rejectUnauthorized:false}:false});
 if(cmd==='migrate'){await pool.query(fs.readFileSync('schema.sql','utf8'));console.log('schema ready')}
 await pool.end();
})().catch(e=>{console.error(e.message);process.exit(1)});
