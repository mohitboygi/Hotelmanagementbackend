// TableTap SaaS backend: multi-hotel QR ordering, menu photos (ready-made library + owner uploads), plans.
require('dotenv').config();
const fs=require('fs'),path=require('path'),crypto=require('crypto'),express=require('express'),helmet=require('helmet'),cors=require('cors'),
 jwt=require('jsonwebtoken'),bcrypt=require('bcryptjs'),rate=require('express-rate-limit'),{Pool}=require('pg'),nodemailer=require('nodemailer');
const {PORT=3000,DATABASE_URL,JWT_SECRET,ADMIN_PASSWORD,ADMIN_PASSWORD_HASH,CORS_ORIGIN='*',PUBLIC_URL='http://localhost:3000',PGSSL,
 ADMIN_EMAIL='mohityadavoffical1@gmail.com',SMTP_HOST,SMTP_PORT=587,SMTP_USER,SMTP_PASS,ALLOW_DEMO_PAY}=process.env;
if(!DATABASE_URL||!JWT_SECRET||JWT_SECRET.length<16||!(ADMIN_PASSWORD||ADMIN_PASSWORD_HASH)){console.error('Set DATABASE_URL, JWT_SECRET (16+ characters) and ADMIN_PASSWORD (or ADMIN_PASSWORD_HASH) in .env');process.exit(1)}

// ---------- helpers
const pool=new Pool({connectionString:DATABASE_URL,ssl:PGSSL==='true'?{rejectUnauthorized:false}:false});
const q1=async(...a)=>(await pool.query(...a)).rows[0];
const mailer=SMTP_HOST?nodemailer.createTransport({host:SMTP_HOST,port:+SMTP_PORT,secure:+SMTP_PORT===465,auth:{user:SMTP_USER,pass:SMTP_PASS}}):null;
const lim=n=>rate({windowMs:60000,max:n,standardHeaders:true,legacyHeaders:false});
const wrap=f=>(q,s,n)=>Promise.resolve(f(q,s,n)).catch(n);
const bad=(s,m,c=400)=>s.status(c).json({error:m}),nf=s=>bad(s,'Not found',404);
const same=(a,b)=>{a=Buffer.from(String(a));b=Buffer.from(String(b));return a.length===b.length&&crypto.timingSafeEqual(a,b)};
const STATUSES=['New','Accepted','Preparing','Ready','Served','Rejected'];
const slugify=s=>String(s).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const sign=(p,e)=>jwt.sign(p,JWT_SECRET,{expiresIn:e});
// every table QR carries a signature, so nobody can place orders for a table number they never scanned
const tsig=(acc,table)=>crypto.createHmac('sha256',JWT_SECRET).update(acc+':'+table).digest('hex').slice(0,10);

// ---------- ready-made photo library: files in web/stock/<dish-name>.jpg (fill it with: npm run stock)
const STOCK_DIR=path.join(__dirname,'web','stock');
const STOCK=(()=>{try{return fs.readdirSync(STOCK_DIR).filter(f=>/\.(jpe?g|png|webp)$/i.test(f))}catch{return[]}})();
const stem=f=>f.replace(/\.\w+$/,'');
const stockFor=name=>{const n=slugify(name),f=STOCK.find(x=>stem(x)===n)||STOCK.find(x=>n.includes(stem(x)));return f?'/stock/'+f:null};
const SEED=JSON.parse(fs.readFileSync(path.join(__dirname,'seed-menu.json'),'utf8'));
const seedMenu=async id=>{
 if((await q1('select count(*)::int c from menu_items where account_id=$1',[id])).c)return;
 for(const m of SEED)await pool.query('insert into menu_items(account_id,name,description,price,category,emoji,veg) values($1,$2,$3,$4,$5,$6,$7)',[id,m.name,m.description||'',m.price,m.category,m.emoji,m.veg])};

// Photo priority: 1) owner's own upload  2) photo owner picked from library  3) library photo matching the dish name  4) generated artwork
const MENU_COLS='id,name,description,price::float,category,emoji,veg,available,stock_url,(photo_data is not null) has_photo,photo_v';
const item=r=>{const lib=r.stock_url||stockFor(r.name);
 return{id:r.id,name:r.name,description:r.description,price:r.price,category:r.category,emoji:r.emoji,veg:r.veg,available:r.available,
 photo:r.has_photo?`/api/photo/${r.id}?v=${r.photo_v}`:lib||`/api/art?e=${encodeURIComponent(r.emoji||'')}&n=${encodeURIComponent(r.name)}`,
 source:r.has_photo?'yours':r.stock_url?'library':lib?'stock':'auto'}};

// ---------- app
const app=express();app.set('trust proxy',1);
app.use(helmet({crossOriginResourcePolicy:{policy:'cross-origin'}}),cors({origin:CORS_ORIGIN==='*'?true:CORS_ORIGIN.split(',')}));
const small=express.json({limit:'200kb'}),big=express.json({limit:'2mb'});
app.use((q,s,n)=>(/^\/api\/owner\/menu\/\d+\/photo$/.test(q.path)?big:small)(q,s,n));
app.use('/stock',express.static(STOCK_DIR,{maxAge:'7d'}));
app.get('/health',(q,s)=>s.json({ok:true}));

app.get('/api/art',(q,s)=>{ // generated artwork used when a dish has no photo at all
 const n=String(q.query.n||''),h=Math.abs([...n].reduce((a,c)=>(a*31+c.charCodeAt(0))|0,7))%360;
 s.type('image/svg+xml').set('Cache-Control','public,max-age=604800').send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h} 70% 84%)"/><stop offset="1" stop-color="hsl(${(h+40)%360} 65% 70%)"/></linearGradient></defs><rect width="400" height="300" fill="url(#g)"/><text x="200" y="180" font-size="120" text-anchor="middle">${esc(String(q.query.e||'🍽️').slice(0,8))}</text></svg>`)});
app.get('/api/photo/:id',wrap(async(q,s)=>{
 const r=await q1('select photo_data,photo_mime from menu_items where id=$1 and photo_data is not null',[+q.params.id]);if(!r)return nf(s);
 s.set({'Content-Type':r.photo_mime,'Cache-Control':'public,max-age=31536000,immutable'}).send(r.photo_data)}));

// ---------- accounts: sign-up, login, admin
const need=role=>wrap(async(q,s,n)=>{
 let t;try{t=jwt.verify((q.headers.authorization||'').replace(/^Bearer /,''),JWT_SECRET)}catch{return bad(s,'Login required',401)}
 if(t.role!==role)return bad(s,'Login required',401);
 if(role==='owner'){ // checked on every request, so disabling an account works immediately
  const a=await q1("select id,slug,tables,(plan_renew<current_date) expired from accounts where id=$1 and status='active'",[t.account]);
  if(!a)return bad(s,'Account not active',401);
  if(a.expired&&q.method!=='GET')return bad(s,'Your plan has expired. Please renew to continue.',402);
  q.acc=a}
 n()});

app.post('/api/signup',lim(5),wrap(async(q,s)=>{
 const b=q.body||{},t=k=>String(b[k]||'').trim();
 const d={hotel_name:t('hotel_name').slice(0,100),owner_name:t('owner_name').slice(0,80),phone:t('phone').replace(/\D/g,'').slice(-10),email:t('email').toLowerCase().slice(0,120),address:t('address').slice(0,300),pincode:t('pincode'),city:t('city').slice(0,60),state:t('state').slice(0,60)};
 if(!d.hotel_name||!d.owner_name||!d.address||!d.city||!d.state)return bad(s,'All fields are required');
 if(!/^[6-9]\d{9}$/.test(d.phone))return bad(s,'Enter a valid 10-digit mobile number');
 if(!/^\S+@\S+\.\S+$/.test(d.email))return bad(s,'Enter a valid email');
 if(!/^\d{6}$/.test(d.pincode))return bad(s,'PIN code must be 6 digits');
 const slug=(slugify(d.hotel_name).slice(0,30)||'hotel')+'-'+crypto.randomBytes(2).toString('hex');
 const r=await q1('insert into accounts(hotel_name,owner_name,phone,email,address,pincode,city,state,slug) values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing returning id',[...Object.values(d),slug]);
 if(!r)return bad(s,'This email or mobile number is already registered',409);
 let mailed=false;
 if(mailer){try{await mailer.sendMail({from:SMTP_USER,to:ADMIN_EMAIL,subject:'New TableTap signup: '+d.hotel_name,text:Object.entries(d).map(([k,v])=>k+': '+v).join('\n')});mailed=true}catch(e){console.error('mail failed:',e.message)}}
 s.status(201).json({ok:true,mailed})}));

app.post('/api/account/login',lim(10),wrap(async(q,s)=>{
 const id=String(q.body.id||'').trim().toLowerCase(),pw=String(q.body.password||''),ph=/^[\d\s+-]+$/.test(id)?id.replace(/\D/g,'').slice(-10):'';
 const a=await q1("select id,hotel_name,owner_name,password_hash from accounts where (email=$1 or phone=$2) and status='active' and password_hash is not null",[id,ph]);
 if(!a||!(await bcrypt.compare(pw,a.password_hash)))return bad(s,'Wrong email/mobile or password, or account not activated yet',401);
 s.json({token:sign({role:'owner',account:a.id},'12h'),hotel_name:a.hotel_name,owner_name:a.owner_name})}));

app.post('/api/admin/login',lim(5),wrap(async(q,s)=>{
 const pw=String(q.body.password||''),ok=ADMIN_PASSWORD?same(pw,ADMIN_PASSWORD):await bcrypt.compare(pw,String(ADMIN_PASSWORD_HASH).trim());
 if(!ok)return bad(s,'Wrong password',401);
 s.json({token:sign({role:'admin'},'2h')})}));
const adm=express.Router();adm.use(need('admin'));app.use('/api/admin',adm);
const CUST_SQL=`select customer_phone phone,(array_agg(customer_name order by id desc))[1] name,count(*)::int orders,coalesce(sum(total) filter(where status<>'Rejected'),0)::float spent,max(created_at) last_visit from orders where account_id=$1 and customer_phone is not null group by customer_phone order by max(created_at) desc limit 500`;
adm.get('/accounts',wrap(async(q,s)=>s.json((await pool.query(`select a.id,a.hotel_name,a.owner_name,a.phone,a.email,a.address,a.pincode,a.city,a.state,a.status,a.plan,a.plan_renew::text,a.slug,a.created_at,
 (select count(*)::int from orders o where o.account_id=a.id) orders_total,
 (select count(*)::int from orders o where o.account_id=a.id and o.created_at>=current_date) orders_today,
 (select coalesce(sum(total) filter(where status='Served'),0)::float from orders o where o.account_id=a.id) revenue,
 (select count(distinct customer_phone)::int from orders o where o.account_id=a.id) customers,
 (select max(created_at) from orders o where o.account_id=a.id) last_order
 from accounts a order by a.id desc limit 500`)).rows)));
adm.get('/accounts/:id/customers',wrap(async(q,s)=>s.json((await pool.query(CUST_SQL,[+q.params.id])).rows)));
adm.post('/accounts/:id/password',wrap(async(q,s)=>{
 const p=String(q.body.password||'');if(p.length<8||p.length>72)return bad(s,'Password must be 8-72 characters');
 const r=await q1("update accounts set password_hash=$1,plan_renew=case when status='pending' then current_date+14 else plan_renew end,status='active' where id=$2 returning id",[await bcrypt.hash(p,12),+q.params.id]);
 if(!r)return nf(s);await seedMenu(r.id);s.json({ok:true})}));
adm.post('/accounts/:id/disable',wrap(async(q,s)=>{const r=await pool.query("update accounts set status='disabled' where id=$1",[+q.params.id]);r.rowCount?s.json({ok:true}):nf(s)}));
adm.post('/accounts/:id/plan',wrap(async(q,s)=>{ // extend a subscription after payment
 const plan=['Trial','Starter','Pro'].includes(q.body.plan)?q.body.plan:null,days=Math.floor(+q.body.days);
 if(!plan||!(days>=1&&days<=730))return bad(s,'plan and days (1-730) required');
 const r=await q1('update accounts set plan=$1,plan_renew=greatest(plan_renew,current_date)+$2::int where id=$3 returning plan,plan_renew::text',[plan,days,+q.params.id]);r?s.json(r):nf(s)}));

// ---------- customer (QR menu): /api/r/<hotel-slug>/...
const pub=express.Router();
app.use('/api/r/:slug',wrap(async(q,s,n)=>{
 const a=await q1("select id,hotel_name,hours,tax_percent::float tax,(plan_renew<current_date) expired from accounts where slug=$1 and status='active'",[q.params.slug]);
 if(!a)return nf(s);q.rest=a;n()}),pub);
pub.get('/',(q,s)=>s.json({name:q.rest.hotel_name,hours:q.rest.hours,tax_percent:q.rest.tax,accepting:!q.rest.expired,demo_pay:ALLOW_DEMO_PAY==='true'}));
pub.get('/menu',wrap(async(q,s)=>s.json((await pool.query(`select ${MENU_COLS} from menu_items where account_id=$1 order by category,id`,[q.rest.id])).rows.map(item))));
pub.post('/orders',lim(20),wrap(async(q,s)=>{
 const R=q.rest,b=q.body||{},table=String(b.table||'').trim().slice(0,10),name=String(b.name||'').trim().slice(0,60),note=String(b.note||'').slice(0,300);
 const phone=String(b.phone||'').replace(/\D/g,'').slice(-10),type=b.type==='Takeaway'?'Takeaway':'Dine-in',pay=b.pay==='online'?'online_simulated':'reception';
 if(R.expired)return bad(s,'This restaurant is not taking orders right now',503);
 if(!table||!same(tsig(R.id,table),b.sig||''))return bad(s,'Invalid table QR code. Please scan the QR on your table again.',403);
 if(!name)return bad(s,'Please enter your name');
 if(!/^[6-9]\d{9}$/.test(phone))return bad(s,'Enter a valid 10-digit mobile number to place the order');
 if(b.consent!==true)return bad(s,'Please agree to share your number with the restaurant');
 if(pay==='online_simulated'&&ALLOW_DEMO_PAY!=='true')return bad(s,'Online payment is not enabled. Please pay at the counter.');
 if(!Array.isArray(b.items)||!b.items.length||b.items.length>50)return bad(s,'items required');
 const want=new Map();
 for(const i of b.items){const id=+i.id,qty=Math.floor(+i.qty);if(!(id>0)||!(qty>=1&&qty<=20))return bad(s,'invalid item');want.set(id,Math.min(20,(want.get(id)||0)+qty))}
 const c=await pool.connect();
 try{
  await c.query('begin');
  const rows=(await c.query('select id,name,price::float,available from menu_items where id=any($1) and account_id=$2',[[...want.keys()],R.id])).rows;
  if(rows.length!==want.size)throw Object.assign(new Error('Some items no longer exist'),{http:400});
  const off=rows.find(r=>!r.available);if(off)throw Object.assign(new Error(off.name+' is sold out'),{http:409});
  const subP=rows.reduce((a,r)=>a+Math.round(r.price*100)*want.get(r.id),0),taxP=Math.round(subP*R.tax/100),sub=subP/100,tax=taxP/100,total=(subP+taxP)/100;
  const tok=crypto.randomBytes(16).toString('hex'),sim=pay==='online_simulated';
  const o=(await c.query('insert into orders(account_id,table_no,customer_name,note,order_type,pay_method,paid,paid_at,subtotal,tax,total,public_token,customer_phone) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id',[R.id,table,name,note,type,pay,sim,sim?new Date():null,sub,tax,total,tok,phone])).rows[0];
  for(const r of rows)await c.query('insert into order_items(order_id,item_id,name,price,qty) values($1,$2,$3,$4,$5)',[o.id,r.id,r.name,r.price,want.get(r.id)]);
  await c.query('commit');
  s.status(201).json({id:o.id,token:tok,subtotal:sub,tax,total,pay_method:pay,paid:sim});
 }catch(e){await c.query('rollback').catch(()=>{});if(e.http)return bad(s,e.message,e.http);throw e}finally{c.release()}}));
pub.get('/orders/:id',wrap(async(q,s)=>{
 const o=await q1('select id,table_no,customer_name,order_type,pay_method,paid,status,subtotal::float,tax::float,total::float,public_token,created_at from orders where id=$1 and account_id=$2',[+q.params.id,q.rest.id]);
 if(!o||!same(o.public_token,q.query.token||''))return nf(s);
 delete o.public_token;o.items=(await pool.query('select name,price::float,qty from order_items where order_id=$1',[o.id])).rows;s.json(o)}));
pub.post('/orders/:id/rating',lim(10),wrap(async(q,s)=>{
 const o=await q1('select public_token,paid from orders where id=$1 and account_id=$2',[+q.params.id,q.rest.id]),st=Math.floor(+q.body.stars);
 if(!o||!same(o.public_token,q.body.token||''))return nf(s);
 if(!o.paid)return bad(s,'Rating is allowed after payment');if(!(st>=1&&st<=5))return bad(s,'stars must be 1-5');
 await pool.query('insert into ratings(order_id,stars,comment) values($1,$2,$3) on conflict(order_id) do update set stars=$2,comment=$3',[+q.params.id,st,String(q.body.comment||'').slice(0,500)]);s.json({ok:true})}));

// ---------- owner dashboard (everything is limited to the owner's own hotel)
const own=express.Router();own.use(need('owner'));app.use('/api/owner',own);
own.get('/orders',wrap(async(q,s)=>s.json((await pool.query(`select o.id,o.table_no,o.customer_name,o.customer_phone,o.note,o.order_type,o.pay_method,o.paid,o.status,o.total::float,o.created_at,
 (select json_agg(json_build_object('name',i.name,'qty',i.qty,'price',i.price::float)) from order_items i where i.order_id=o.id) items
 from orders o where o.account_id=$1 and ($2::text is null or o.status=$2) order by o.id desc limit 200`,[q.acc.id,STATUSES.includes(q.query.status)?q.query.status:null])).rows)));
own.patch('/orders/:id/status',wrap(async(q,s)=>{
 if(!STATUSES.includes(q.body.status))return bad(s,'invalid status');
 const r=await q1('update orders set status=$1 where id=$2 and account_id=$3 returning id,status',[q.body.status,+q.params.id,q.acc.id]);r?s.json(r):nf(s)}));
own.post('/orders/:id/payment-received',wrap(async(q,s)=>{
 const r=await q1('update orders set paid=true,paid_at=coalesce(paid_at,now()) where id=$1 and account_id=$2 returning id,paid',[+q.params.id,q.acc.id]);r?s.json(r):nf(s)}));

const itemVals=b=>{const n=String(b.name||'').trim().slice(0,80),p=+b.price;
 return n&&p>0&&p<100000?[n,String(b.description||'').slice(0,300),p,String(b.category||'Other').trim().slice(0,40)||'Other',String(b.emoji||'🍽️').slice(0,8),b.veg!==false]:null};
own.get('/menu',wrap(async(q,s)=>s.json((await pool.query(`select ${MENU_COLS} from menu_items where account_id=$1 order by category,id`,[q.acc.id])).rows.map(item))));
own.post('/menu',wrap(async(q,s)=>{const v=itemVals(q.body);if(!v)return bad(s,'name and a valid price are required');
 const r=await q1(`insert into menu_items(account_id,name,description,price,category,emoji,veg) values($1,$2,$3,$4,$5,$6,$7) returning ${MENU_COLS}`,[q.acc.id,...v]);s.status(201).json(item(r))}));
own.put('/menu/:id',wrap(async(q,s)=>{const v=itemVals(q.body);if(!v)return bad(s,'name and a valid price are required');
 const r=await q1(`update menu_items set name=$1,description=$2,price=$3,category=$4,emoji=$5,veg=$6 where id=$7 and account_id=$8 returning ${MENU_COLS}`,[...v,+q.params.id,q.acc.id]);r?s.json(item(r)):nf(s)}));
own.patch('/menu/:id/availability',wrap(async(q,s)=>{
 const r=await q1('update menu_items set available=$1 where id=$2 and account_id=$3 returning id,available',[q.body.available===true,+q.params.id,q.acc.id]);r?s.json(r):nf(s)}));
own.delete('/menu/:id',wrap(async(q,s)=>{const r=await pool.query('delete from menu_items where id=$1 and account_id=$2',[+q.params.id,q.acc.id]);r.rowCount?s.json({ok:true}):nf(s)}));

// feature 2: owner uploads their own photo for a dish (browser sends a resized JPEG/PNG/WebP as a data URL)
own.post('/menu/:id/photo',wrap(async(q,s)=>{
 const m=/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(q.body.image||''));if(!m)return bad(s,'Send a JPG, PNG or WebP image');
 const b=Buffer.from(m[2],'base64'),real=(b[0]===0xff&&b[1]===0xd8)||b.slice(1,4).toString()==='PNG'||b.slice(8,12).toString()==='WEBP';
 if(!real||b.length<200||b.length>1.5e6)return bad(s,'Image must be a real JPG, PNG or WebP under 1.5 MB');
 const r=await q1('update menu_items set photo_data=$1,photo_mime=$2,photo_v=photo_v+1 where id=$3 and account_id=$4 returning id',[b,'image/'+m[1],+q.params.id,q.acc.id]);r?s.json({ok:true}):nf(s)}));
// back to the default photo (removes both the owner's upload and any library pick)
own.delete('/menu/:id/photo',wrap(async(q,s)=>{
 const r=await q1('update menu_items set photo_data=null,photo_mime=null,stock_url=null,photo_v=photo_v+1 where id=$1 and account_id=$2 returning id',[+q.params.id,q.acc.id]);r?s.json({ok:true}):nf(s)}));
// feature 1: browse the ready-made photo library and pick one for any dish
own.get('/stock',(q,s)=>{const t=slugify(q.query.q||'');
 s.json(STOCK.filter(f=>!t||stem(f).includes(t)).slice(0,60).map(f=>({file:f,name:stem(f).replace(/-/g,' '),url:'/stock/'+f})))});
own.post('/menu/:id/stock',wrap(async(q,s)=>{
 if(!STOCK.includes(q.body.file))return bad(s,'Unknown library photo');
 const r=await q1('update menu_items set stock_url=$1,photo_data=null,photo_mime=null,photo_v=photo_v+1 where id=$2 and account_id=$3 returning id',['/stock/'+q.body.file,+q.params.id,q.acc.id]);r?s.json({ok:true}):nf(s)}));

own.get('/customers',wrap(async(q,s)=>s.json((await pool.query(CUST_SQL,[q.acc.id])).rows)));
own.get('/sales',wrap(async(q,s)=>{
 const items=(await pool.query(`select m.id,m.name,m.category,coalesce(sum(i.qty),0)::int sold,coalesce(sum(i.qty*i.price),0)::float revenue
  from menu_items m left join (select oi.item_id,oi.qty,oi.price from order_items oi join orders o on o.id=oi.order_id where o.status='Served' and o.account_id=$1) i on i.item_id=m.id
  where m.account_id=$1 group by m.id order by sold desc,m.name`,[q.acc.id])).rows;
 const t=await q1(`select count(*)::int orders,coalesce(sum(total),0)::float revenue from orders where status='Served' and account_id=$1`,[q.acc.id]);
 const rt=await q1('select round(avg(r.stars),2)::float avg,count(*)::int n from ratings r join orders o on o.id=r.order_id where o.account_id=$1',[q.acc.id]);
 s.json({total_orders:t.orders,total_revenue:t.revenue,pieces_sold:items.reduce((a,i)=>a+i.sold,0),best:items[0]||null,lowest:items[items.length-1]||null,items,rating:rt})}));
own.get('/profile',wrap(async(q,s)=>s.json(await q1('select hotel_name name,hours,tax_percent::float,tables,slug,plan,plan_renew::text,(plan_renew-current_date)::int days_left from accounts where id=$1',[q.acc.id]))));
own.patch('/profile',wrap(async(q,s)=>{
 const b=q.body,name=String(b.name||'').trim().slice(0,100),tax=+b.tax_percent,tables=Math.floor(+b.tables);
 if(!name)return bad(s,'name required');if(!(tax>=0&&tax<=28))return bad(s,'tax must be 0-28');if(!(tables>=1&&tables<=200))return bad(s,'tables must be 1-200');
 s.json(await q1('update accounts set hotel_name=$1,hours=$2,tax_percent=$3,tables=$4 where id=$5 returning hotel_name name,hours,tax_percent::float,tables',[name,String(b.hours||'').slice(0,40),tax,tables,q.acc.id]))}));
own.get('/qr',(q,s)=>{const base=PUBLIC_URL.replace(/#.*/,'');
 s.json(Array.from({length:q.acc.tables},(_,i)=>{const t=String(i+1);return{table:t,url:`${base}#/r/${q.acc.slug}/t/${t}/${tsig(q.acc.id,t)}`}}))});

app.use('/api',(q,s)=>nf(s));
app.use((e,q,s,n)=>{console.error(e);s.status(500).json({error:'Server error'})});
app.listen(PORT,()=>console.log('TableTap API on :'+PORT+' | library photos: '+STOCK.length));
