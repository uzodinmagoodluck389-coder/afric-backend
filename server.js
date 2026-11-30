const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const app = express();
app.use(cors());
app.use(express.json());

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const VTPASS_API_KEY = process.env.VTPASS_API_KEY;
const VTPASS_SECRET_KEY = process.env.VTPASS_SECRET_KEY;
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET;
const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID;
const PAYPAL_SECRET = process.env.PAYPAL_SECRET;
const PAYPAL_API = process.env.PAYPAL_API || 'https://api-m.paypal.com';
const FRONTEND_URL = process.env.FRONTEND_URL;

function fieldFor(currency){
  if(currency==='USD') return 'balance_usd';
  if(currency==='GBP') return 'balance_gbp';
  return 'balance_ngn';
}

async function getWallet(email){
  let { data } = await supabase.from('wallets').select('*').eq('email', email).single();
  if(!data){
    let { data: created } = await supabase.from('wallets').insert([{email, balance_ngn:0, balance_usd:0, balance_gbp:0}]).select().single();
    return created;
  }
  return data;
}

async function credit(email, currency, amount, reference, type){
  let wallet = await getWallet(email);
  let field = fieldFor(currency);
  let newBal = Number(wallet[field]||0) + Number(amount);
  await supabase.from('wallets').update({[field]: newBal, updated_at: new Date().toISOString()}).eq('email', email);
  await supabase.from('transactions').insert([{email, type, amount, currency, reference}]);
  return newBal;
}

async function debit(email, currency, amount){
  let wallet = await getWallet(email);
  let field = fieldFor(currency);
  if(Number(wallet[field]||0) < Number(amount)) return null;
  let newBal = Number(wallet[field]) - Number(amount);
  await supabase.from('wallets').update({[field]: newBal, updated_at: new Date().toISOString()}).eq('email', email);
  return newBal;
}

app.get('/', (req,res)=>res.send('AFRIC 3-Currency Supabase Backend Running'));

app.get('/balance', async (req,res)=>{
  let w = await getWallet(req.query.email);
  res.json({ balance_ngn: Number(w.balance_ngn||0), balance_usd: Number(w.balance_usd||0), balance_gbp: Number(w.balance_gbp||0) });
});

// NAIRA - Paystack
app.post('/verify-payment', async (req,res)=>{
  const {reference, email} = req.body;
  try{
    const r = await fetch(`https://api.paystack.co/transaction/verify/${reference}`, { headers:{Authorization:`Bearer ${PAYSTACK_SECRET}`} });
    const data = await r.json();
    if(data.data?.status === 'success'){
      let { data: exists } = await supabase.from('transactions').select('id').eq('reference', reference).single();
      if(exists) return res.json({success:false, message:'Already credited'});
      let newBal = await credit(email, 'NGN', data.data.amount/100, reference, 'fund_ngn');
      return res.json({success:true, balance_ngn: newBal});
    }
    res.json({success:false, message:'Paystack not successful'});
  }catch(e){ res.json({success:false, message:e.message}); }
});

// DOLLAR + POUND - PayPal (auto detects currency from order)
async function getPayPalToken(){
  const auth = Buffer.from(PAYPAL_CLIENT_ID+':'+PAYPAL_SECRET).toString('base64');
  const r = await fetch(PAYPAL_API + '/v1/oauth2/token', { method:'POST', headers:{Authorization:`Basic ${auth}`, 'Content-Type':'application/x-www-form-urlencoded'}, body:'grant_type=client_credentials' });
  const d = await r.json(); return d.access_token;
}
app.post('/verify-paypal', async (req,res)=>{
  const {orderID, email} = req.body;
  try{
    const token = await getPayPalToken();
    const r = await fetch(`${PAYPAL_API}/v2/checkout/orders/${orderID}`, { headers:{Authorization:`Bearer ${token}`} });
    const data = await r.json();
    if(data.status === 'COMPLETED' || data.status === 'APPROVED'){
      let { data: exists } = await supabase.from('transactions').select('id').eq('reference', orderID).single();
      if(exists) return res.json({success:false, message:'Already credited'});
      let unit = data.purchase_units[0];
      let amt = parseFloat(unit.amount.value);
      let curr = unit.amount.currency_code; // USD or GBP - PayPal tells us
      if(curr !== 'USD' && curr !== 'GBP') return res.json({success:false, message:'Unsupported currency '+curr});
      let newBal = await credit(email, curr, amt, orderID, curr==='GBP' ? 'fund_gbp' : 'fund_usd');
      return res.json({success:true, currency: curr, balance: newBal});
    }
    res.json({success:false, message:'PayPal not completed'});
  }catch(e){ res.json({success:false, message:e.message}); }
});

// BUY DATA - NGN / USD / GBP
app.post('/buy-data', async (req,res)=>{
  const {email, phone, network, variation_code, sell_price, currency} = req.body;
  try{
    const r = await fetch('https://vtpass.com/api/pay', {
      method:'POST',
      headers:{'api-key':VTPASS_API_KEY,'secret-key':VTPASS_SECRET_KEY,'Content-Type':'application/json'},
      body: JSON.stringify({ request_id:'AFRIC_'+Date.now(), serviceID: network, billersCode: phone, variation_code, amount:'', phone })
    });
    const data = await r.json();
    if(data.code === '000'){
      let newBal = await debit(email, currency, sell_price);
      if(newBal === null) return res.json({success:false, message:'Insufficient balance'});
      await supabase.from('transactions').insert([{email, type:'buy_data', amount:-sell_price, currency, reference:'AFRIC_'+Date.now()}]);
      return res.json({success:true, data, new_balance: newBal});
    }
    res.json({success:false, message: data.response_description || 'VTpass failed'});
  }catch(e){ res.json({success:false, message:e.message}); }
});

app.get('/owner-wallets', async (req,res)=>{
  if(req.query.key !== process.env.OWNER_KEY) return res.status(403).json({error:'Forbidden'});
  let { data } = await supabase.from('wallets').select('*').order('updated_at',{ascending:false});
  res.json(data);
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, ()=>console.log('Running '+PORT));