import {cairoDayStart,shiftDay,validDate} from '../utils/financeDates.js';
import {hasAdminPermission} from '../config/adminPermissions.js';
import GuestContact from '../models/guestContact.model.js';
import {attachGuestContacts,guestContactExpiry,guestPhoneFingerprint} from '../utils/guestContact.js';
import {trackingCutoff} from '../utils/guestTracking.js';
import {getRedis} from '../lib/redis.js';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {checkoutAddress,checkoutPhone} from '../utils/checkoutAddress.js';
import SavedAddress,{addressRecord} from '../models/savedAddress.model.js';
import {publicCache} from '../lib/publicCache.js';
import {getShopSettings,servesAddress} from "../models/shopSettings.model.js";
import mongoose from "mongoose";
import {checkoutGate} from "../utils/checkoutGate.js";
import { scheduledDeliveryDate, findDeliveryWindow } from "../utils/deliverySchedule.js";
import Cart from "../models/cart.model.js";
import Product from "../models/product.model.js";
import DeliveryInfo from "../models/deliveryInfo.model.js";
import User from "../models/user.model.js";
import Order from "../models/order.model.js";
import Counter from "../models/counter.model.js";
import { notifyAdmins, notifyUser } from "../utils/notify.js";
import {
  ADMIN_TRANSITIONS,
  MAX_QTY,
  PRODUCT_LIMIT_MESSAGE,
  CUSTOMER_STATUS_MESSAGES,
  CURRENT_STATUSES,
  CUSTOMER_CANCELLABLE,
  FINISHED_STATUSES,
  ORDER_STATUSES,
} from "../config/shop.js";
import { computeTotals, round2, unitPriceOf, quantityRuleError, usesStock } from "../utils/pricing.js";
import { fail, isValidId, serverError } from "../utils/http.js";

const restock = (items) =>
  Promise.all(
    items.filter((i) => i.product).map((i) =>
      Product.updateOne({ _id: i.product }, { $inc: { stock: i.quantity } }),
    ),
  );

// ---------------- العميل ----------------

const cairoDay=date=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Africa/Cairo',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
const dailyPhonePattern=/^01[0125]\d{8}$/;
const trackingCode=(order,key=order.checkoutKey)=>{
 if(!key||!process.env.JWT_ACCESS_SECRET)return '';
 const digest=createHmac('sha256',process.env.JWT_ACCESS_SECRET).update('lotta:guest-code:v1:'+order.orderNumber+':'+key).digest();
 return String((digest.readUInt32BE(0)+(order.trackingCodeOffset||0))%10000).padStart(4,'0');
};
const receipt=(order,key)=>({orderNumber:order.orderNumber,total:order.total,deliveryFee:order.deliveryFee,deliveryDate:order.deliveryDate,deliverySlot:order.deliverySlot,deliveryWindow:order.deliveryWindow,source:order.source,requiresPhoneConfirmation:order.requiresPhoneConfirmation,trackingCode:trackingCode(order,key)});

function guestLines(lines){
 if(!Array.isArray(lines)||!lines.length||lines.length>50)throw Error('راجع المنتجات الموجودة في السلة');
 const seen=new Set();
 return lines.map(line=>{
  const {productId,quantity}=line??{};
  if(quantity>MAX_QTY)throw Error(PRODUCT_LIMIT_MESSAGE);
  if(typeof productId!=='string'||!isValidId(productId)||seen.has(productId.toLowerCase())||
     !Number.isFinite(quantity)||quantity<0.001||Math.abs(quantity*1000-Math.round(quantity*1000))>1e-8)
   throw Error('راجع المنتجات والكميات الموجودة في السلة');
  seen.add(productId.toLowerCase());
  return {product:productId.toLowerCase(),quantity};
 });
}

function checkout({guest=false,quote=false}={}){
 return async (req,res)=>{
  const key=req.get('Idempotency-Key');
  if(!quote&&(guest||req.authMode==='web')&&!key)return fail(res,400,'مفتاح الطلب مطلوب');
  if(key!==undefined&&!/^[a-zA-Z0-9_-]{16,128}$/.test(key))return fail(res,400,'مفتاح الطلب غير صالح');
  const user=req.user;
  const identity=guest?{source:'guest',user:null}:{user:user._id};
  const prior={...identity,checkoutKey:key};
  const reply=(order,status)=>res.status(status).json({success:true,message:'تم استلام طلبك.',order:guest?receipt(order,key):order});
  const reject=(status,message)=>{throw Object.assign(new Error(message),{checkoutStatus:status})};
  let session,release,order,preview,replayed;
  try{
   if(!quote&&key){
    const existing=await Order.findOne(prior).select('+trackingCodeOffset');
    if(existing)return reply(existing,200);
   }
   const deliverySlot=req.body?.deliverySlot;
   const requestedWindow=req.body?.deliveryWindow;
   if(deliverySlot!==undefined&&requestedWindow!==undefined)return fail(res,400,'اختار فترة توصيل واحدة');
   if(deliverySlot!==undefined&&!([16,17,18,19].includes(deliverySlot)))return fail(res,400,'اختار فترة توصيل صحيحة');
   let lines,info,name;
   if(guest){
    if(!req.body?.delivery&&!quote)return fail(res,404,'لم يتم تسجيل الطلب السابق');
    name=typeof req.body?.name==='string'?req.body.name.trim().replace(/\s+/g,' '):'';
    if(name.length>100||name.split(' ').length<2||!name.split(' ').every(part=>/^\p{L}[\p{L}\p{M}'’.-]*$/u.test(part)))
     return fail(res,400,'اكتب اسمك الثنائي');
    try{info=checkoutAddress(req.body.delivery);lines=guestLines(req.body.items)}catch(e){return fail(res,400,e.message)}
   }
   release=await checkoutGate.acquire();
   if(!release){res.set('Retry-After','1');return fail(res,503,'الطلبات مشغولة حالياً، جرّب مرة تانية')}
   session=await mongoose.startSession();
   await session.withTransaction(async()=>{
    replayed=false;
    if(!quote&&key){
     order=await Order.findOne(prior).select('+trackingCodeOffset').session(session);
     if(order){replayed=true;return}
    }
    const settings=await getShopSettings(session);
    if(!settings.acceptingOrders)reject(409,'استقبال الطلبات متوقف مؤقتاً');
    let cart,delivery=info,itemsInput=lines;
    if(!guest){
     if(req.authMode==='web'&&!/^\+201[0125]\d{8}$/.test(user.phone??''))reject(400,'أكمل رقم تليفونك أولاً');
     cart=await Cart.findOne({user:user._id}).session(session);
     if(!cart?.items.length)reject(400,'السلة فاضية');
     itemsInput=cart.items;
     delivery=await DeliveryInfo.findOne({user:user._id}).session(session);
     const addressKey=req.body?.addressKey;
     if(addressKey!==undefined){
      if(typeof addressKey!=='string'||! /^[a-f0-9]{64}$/.test(addressKey))reject(400,'عنوان غير صالح');
      if(!delivery||addressRecord(delivery).key!==addressKey)delivery=(await SavedAddress.findOne({user:user._id,key:addressKey}).session(session))?.address;
     }
    }
    if(!delivery)reject(400,'أكمل معلومات التوصيل أولاً');
    if(!servesAddress(settings,delivery))reject(400,'التوصيل غير متاح في هذه المنطقة حالياً');
    // Every accepted order writes the same counter inside its transaction. A concurrent write
    // retries with a fresh snapshot before checking the order history and the promotion.
    const counter=quote?null:await Counter.findOneAndUpdate({_id:'order'},{$inc:{seq:1}},{upsert:true,new:true,session});
    const phone=checkoutPhone(delivery.phone1);
    const accountPhone=checkoutPhone(user?.phone);
    const phones=[...new Set([phone,accountPhone].filter(Boolean).flatMap(n=>[n,'+2'+n,'002'+n]))];
    const history=[{'delivery.phone1':{$in:phones}},{accountPhone:{$in:phones}}];
    if(process.env.JWT_ACCESS_SECRET&&phones.length)history.push({guestPhoneHash:{$in:[...new Set([phone,accountPhone].filter(Boolean))].map(guestPhoneFingerprint)}});
    if(guest&&!quote&&!process.env.JWT_ACCESS_SECRET)reject(503,'إتمام طلبات الضيوف غير متاح مؤقتًا');
    if(user)history.push({user:user._id});
    if(settings.firstOrderFree){
     const linked=await User.findOne({phone:{$in:phones},role:'customer'}).select('_id').session(session);
     if(linked)history.push({user:linked._id});
    }
    let dailyRepeatCount;
    if(!quote){
     if(!dailyPhonePattern.test(phone))reject(400,'رقم الموبايل لازم يكون ١١ رقم ويبدأ بـ 010 أو 011 أو 012 أو 015');
     const now=new Date();
     const recent=await Order.find({createdAt:{$gte:new Date(now.getTime()-26*60*60*1000)},$or:history}).select('createdAt').session(session).lean();
     const today=cairoDay(now);
     dailyRepeatCount=recent.filter(previous=>cairoDay(previous.createdAt)===today).length+1;
     if(dailyRepeatCount>3)reject(429,'عفوًا، طلبت ٣ مرات النهارده. تقدر تطلب تاني بكرة.');
    }
    const firstOrder=settings.firstOrderFree&&!(await Order.exists({$or:history}).session(session));
    const products=await Product.find({_id:{$in:itemsInput.map(i=>i.product)},isActive:{$ne:false},purchasable:{$ne:false}}).session(session);
    const byId=new Map(products.map(p=>[String(p._id),p]));
    const quantitiesByProduct=new Map();
    const items=[...itemsInput].sort((a,b)=>String(a.product).localeCompare(String(b.product))).map(line=>{
     const p=byId.get(String(line.product)),quantity=line.quantity;
     if(!p)reject(409,'فيه منتج في السلة لم يعد متاحاً، راجع السلة');
     if(!Number.isFinite(quantity)||quantity<0.001)reject(400,'الكمية غير صحيحة');
     const productKey=String(p._id);
     const totalQuantity=Math.round(((quantitiesByProduct.get(productKey)||0)+quantity)*1000)/1000;
     if(totalQuantity>MAX_QTY)reject(400,PRODUCT_LIMIT_MESSAGE);
     quantitiesByProduct.set(productKey,totalQuantity);
     const quantityError=quantityRuleError(p,totalQuantity);
     if(quantityError)reject(400,quantityError);
     if(usesStock(p)&&p.stock<totalQuantity)reject(409,'المخزون غير كافٍ');
     const unitPrice=unitPriceOf(p);
     return {product:p._id,name:p.name,image:p.image,unit:p.unit,unitPrice,quantity,lineTotal:round2(unitPrice*quantity),stockDebited:usesStock(p)};
    });
    const totals=computeTotals(items,{...settings,firstOrder});
    const requiresPhoneConfirmation=totals.subtotal>=700;
    const initialStatus=requiresPhoneConfirmation?'placed':'preparing';
    const deliveryWindow=requestedWindow===undefined?undefined:findDeliveryWindow(settings.deliverySchedule,requestedWindow);
    if(requestedWindow!==undefined&&!deliveryWindow)reject(409,'مواعيد التوصيل اتحدّثت. اختار فترة من المواعيد الجديدة.');
    const deliveryDate=scheduledDeliveryDate(new Date(),deliverySlot===undefined&&!deliveryWindow?settings.cutoffHour:24);
    const pricedItems=items.map(({product,quantity,unitPrice})=>[String(product),quantity,unitPrice]);
    const quoteKey=createHash('sha256').update(JSON.stringify(deliveryWindow?[pricedItems,totals,deliveryDate,deliveryWindow]:deliverySlot===undefined?[pricedItems,totals,deliveryDate]:[pricedItems,totals,deliveryDate,deliverySlot])).digest('hex');
    if(quote){preview={items,...totals,deliveryDate,deliverySlot,deliveryWindow,quoteKey,requiresPhoneConfirmation};return}
    if((guest||req.body?.quoteKey!==undefined)&&req.body?.quoteKey!==quoteKey)
     reject(409,'الإجمالي أو موعد التوصيل اتغيّر. راجع الطلب قبل التأكيد.');
    for(const {product,quantity,stockDebited} of items){
     if(!stockDebited)continue;
     const result=await Product.updateOne({_id:product,isActive:{$ne:false},purchasable:{$ne:false},stockMode:'stock',stock:{$gte:quantity}},{$inc:{stock:-quantity}},{session});
     if(!result.modifiedCount)reject(409,'المخزون غير كافٍ');
    }
    const address=Object.fromEntries(['city','governorate','neighborhood','building','apartment','floor','street','landmark','phone1','phone2'].map(k=>[k,delivery[k]]));
    address.whatsapp=delivery.whatsapp||address.phone1;
    const guestContactExpiresAt=guest?guestContactExpiry():undefined;
    let contact;
    if(guest){
     const {phone2,whatsapp}=address;
     contact={phone1:phone,phone2,whatsapp,expiresAt:guestContactExpiresAt};
     delete address.phone1;delete address.phone2;delete address.whatsapp;
    }
    let trackingCodeOffset;
    if(guest){
     const priorCodes=await Order.find({source:'guest',guestPhoneHash:guestPhoneFingerprint(phone),createdAt:{$gte:trackingCutoff()}})
      .select('orderNumber +trackingCodeOffset +checkoutKey').session(session).lean();
     const used=new Set(priorCodes.map(existing=>trackingCode(existing)));
     const draft={orderNumber:100000+counter.seq};
     trackingCodeOffset=0;
     while(used.has(trackingCode({...draft,trackingCodeOffset},key)))trackingCodeOffset++;
    }
    const customer=guest?{username:name}:{username:user.displayName||user.username,email:user.email};
    [order]=await Order.create([{orderNumber:100000+counter.seq,...identity,guestContactExpiresAt,guestPhoneHash:guest?guestPhoneFingerprint(phone):undefined,accountPhone:accountPhone||undefined,items,...totals,delivery:address,deliveryPin:guest?delivery.pin:undefined,requiresPhoneConfirmation,dailyRepeatCount,trackingCodeOffset,customer,status:initialStatus,statusHistory:[{status:initialStatus}],checkoutKey:key,deliveryDate,deliverySlot,deliveryWindow,paymentMethod:'cod',paymentStatus:'pending'}],{session});
    if(guest)await GuestContact.create([{_id:order._id,...contact}],{session});
    if(cart){cart.items=[];await cart.save({session})}
   });
   release();release=undefined;
   if(quote)return res.json({success:true,quote:preview});
   if(replayed)return reply(order,200);
   await publicCache.invalidate('catalog','search');
   reply(order,201);
   // The order is committed. Push delivery must not delay the customer's receipt.
   await notifyAdmins({title:order.dailyRepeatCount>1?'طلب متكرر لنفس العميل':'طلب جديد',body:order.dailyRepeatCount>1?`طلب #${order.orderNumber} هو الطلب رقم ${order.dailyRepeatCount} لنفس العميل أو رقم الهاتف النهارده`:`طلب #${order.orderNumber}`,orderId:order._id}).catch(()=>{});
  }catch(error){
   if(error.checkoutStatus)return fail(res,error.checkoutStatus,error.message);
   if(!quote&&key&&error.code===11000){const existing=await Order.findOne(prior).select('+trackingCodeOffset');if(existing)return reply(existing,200)}
   return serverError(res,error,'checkout');
  }finally{release?.();await session?.endSession()}
 };
}

export const createOrder=checkout();
export const quoteOrder=checkout({quote:true});
export const createGuestOrder=checkout({guest:true});
export const quoteGuestOrder=checkout({guest:true,quote:true});

const trackAttemptsScript="local n=tonumber(redis.call('GET',KEYS[1]) or '0'); if n>=8 then return 0 end; n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return 1";
const releaseTrackingAttempt="local n=tonumber(redis.call('GET',KEYS[1]) or '0'); if n==1 then redis.call('DEL',KEYS[1]) elseif n>1 then redis.call('DECR',KEYS[1]) end";
const guestTrackingFields='orderNumber status statusHistory createdAt deliveryDate deliverySlot deliveryWindow courierDeliveredAt requiresPhoneConfirmation';
function guestTrackingSummary(order){
 const {orderNumber,status,statusHistory,createdAt,deliveryDate,deliverySlot,deliveryWindow,courierDeliveredAt,requiresPhoneConfirmation}=order;
 return {orderNumber,status,statusHistory,createdAt,deliveryDate,deliverySlot,deliveryWindow,courierDeliveredAt,requiresPhoneConfirmation};
}
async function matchGuestOrder(req,res,includeItems=false){
 const phone=checkoutPhone(req.body?.phone),code=req.body?.code;
 if(!dailyPhonePattern.test(phone)||typeof code!=='string'||!/^\d{4}$/.test(code)){
  fail(res,400,'اكتب رقم الموبايل وكود التتبّع المكوّن من ٤ أرقام');return null;
 }
 if(!process.env.JWT_ACCESS_SECRET){fail(res,503,'التتبّع غير متاح مؤقتًا');return null;}
 const fingerprint=guestPhoneFingerprint(phone);
 const redis=getRedis(),key='lotta:track-invalid:'+fingerprint;
 const admitted=await redis.eval(trackAttemptsScript,1,key,86400);
 if(!Number(admitted)){
  const remaining=await redis.ttl(key);
  res.set('Retry-After',String(Math.max(1,remaining)));
  fail(res,429,'محاولات كتير. جرّب بعد انتهاء مدة الانتظار أو تواصل مع خدمة العملاء.');return null;
 }
 const fields=guestTrackingFields+' +trackingCodeOffset +checkoutKey';
 const candidates=await Order.find({source:'guest',guestPhoneHash:fingerprint,createdAt:{$gte:trackingCutoff()}}).select(includeItems?fields+' items':fields).limit(50).lean();
 const matches=candidates.filter(order=>{const expected=trackingCode(order);return expected&&timingSafeEqual(Buffer.from(expected),Buffer.from(code));});
 if(matches.length!==1){fail(res,404,'رقم الموبايل أو كود التتبّع غير صحيح، أو انتهت صلاحيته');return null;}
 await redis.eval(releaseTrackingAttempt,1,key);
 return matches[0];
}
export async function listGuestOrdersByPhone(req,res){
 res.set('Cache-Control','no-store');
 try{
  const order=await matchGuestOrder(req,res);
  if(!order)return;
  return res.json({order:guestTrackingSummary(order)});
 }catch(error){return serverError(res,error,'guest tracking');}
}

function cannotCancelDispatched(res,status,order){
 if(!['prepared','out_for_delivery','delivered'].includes(status))return false;
 res.status(409).json({success:false,code:status==='prepared'?'ORDER_PREPARED':'ORDER_OUT_FOR_DELIVERY',order,message:status==='prepared'?'عفوًا، لا يمكن إلغاء الطلب بعد اكتمال التعبئة.':'عفوًا، لم يتم إلغاء الطلب. الطلب خرج للتوصيل بالفعل.'});
 return true;
}

export async function cancelGuestOrder(req,res){
 res.set('Cache-Control','no-store');
 const order=await matchGuestOrder(req,res,true);
 if(!order)return;
 if(order.status==='cancelled')return res.json({success:true,message:'تم إلغاء الطلب'});
 if(cannotCancelDispatched(res,order.status,guestTrackingSummary(order)))return;
 if(!CUSTOMER_CANCELLABLE.includes(order.status))return fail(res,400,'لا يمكن إلغاء الطلب في حالته الحالية');
 if(!await transition(order,'cancelled','customer')){
  const latest=await Order.findById(order._id).select(guestTrackingFields).lean();
  if(latest&&cannotCancelDispatched(res,latest.status,guestTrackingSummary(latest)))return;
  return fail(res,409,'حالة الطلب اتغيرت، حدّث الصفحة');
 }
 await notifyAdmins({title:'تم إلغاء طلب',body:`العميل ألغى الطلب #${order.orderNumber}`,orderId:order._id});
 return res.json({success:true,message:'تم إلغاء الطلب'});
}

const pageParams = (query, defaultLimit = 20) => {
  const page = Math.max(1, parseInt(query.page) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(query.limit) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
};

// طلبات العميل (الأحدث أولاً)
export const getMyOrders = async (req, res) => {
  try {
    const { skip, limit } = pageParams(req.query);
    const orders = await Order.find({ user: req.user._id })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);
    res.json({ success: true, orders });
  } catch (error) {
    serverError(res, error, "getMyOrders");
  }
};

// طلب واحد: صاحبه أو الـ admin
export const getOrderById = async (req, res) => {
  try {
    const { id } = req.params;
    const order = isValidId(id) ? await Order.findById(id).select(req.user.role==="admin"?"+archivedAt +deliveryPin":"+archivedAt") : null;
    const allowed = order && ((!order.archivedAt && hasAdminPermission(req.user,"orders.read","orders.update","orders.cancel","orders.delete","dispatch.read","dispatch.assign","dispatch.approve")) || String(order.user) === String(req.user._id));
    if (!allowed) return fail(res, 404, "الطلب غير موجود");
    const [visibleOrder]=req.user.role==="admin"?await attachGuestContacts([order]):[order];
    res.json({ success: true, order:visibleOrder });
  } catch (error) {
    serverError(res, error, "getOrderById");
  }
};

// يغيّر الحالة بشكل ذرّي (لو الحالة اتغيرت في نفس اللحظة الطلب بيفشل بدل ما يحصل تعارض)
const transition = async (order,status,cancelledBy="",archive=false)=>{
 const at=new Date();
 const session=await mongoose.startSession();
 let changed=false;
 try{
 await session.withTransaction(async()=>{
  const result=await Order.updateOne({_id:order._id,status:order.status,archivedAt:null},{$set:{status,...(status==="cancelled"?{cancelledBy}:{}),...(archive?{archivedAt:at}:{})},$push:{statusHistory:{status,at}}},{session});
  changed=Boolean(result.modifiedCount);
  if(changed&&status==="cancelled")for(const item of order.items)if(item.product&&item.stockDebited!==false)await Product.updateOne({_id:item.product},{$inc:{stock:item.quantity}},{session});
 });
 if(changed && status==="cancelled")await publicCache.invalidate("catalog","search");
 return changed;
 }finally{await session.endSession();}
};

// إلغاء من العميل: قبل "الخروج للتوصيل" بس، والمخزون بيرجع
export const cancelOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const order = isValidId(id) ? await Order.findById(id) : null;
    if (!order || String(order.user) !== String(req.user._id)) {
      return fail(res, 404, "الطلب غير موجود");
    }
    if (cannotCancelDispatched(res,order.status))return;
    if (!CUSTOMER_CANCELLABLE.includes(order.status)) {
      return fail(res, 400, "لا يمكن إلغاء الطلب في حالته الحالية");
    }
    if (!(await transition(order, "cancelled", "customer"))) {
      const latest=await Order.findById(order._id).select('status').lean();
      if(cannotCancelDispatched(res,latest?.status))return;
      return fail(res, 409, "حالة الطلب اتغيرت، حدّث الصفحة");
    }
    await notifyAdmins({
      title: "تم إلغاء طلب",
      body: `العميل ألغى الطلب #${order.orderNumber}`,
      orderId: order._id,
    });
    res.json({ success: true, message: "تم إلغاء الطلب", order: await Order.findById(id) });
  } catch (error) {
    serverError(res, error, "cancelOrder");
  }
};

// ---------------- الـ admin ----------------

// scope=current (الافتراضي) | finished
export const getAllOrders = async (req, res) => {
  try {
    const {scope,status,date,bookedDate,overdue,courierId}=req.query;
    if(scope!==undefined&&!["current","finished","all"].includes(scope))return fail(res,400,"Invalid scope");
    const statuses=scope==="finished"?FINISHED_STATUSES:scope==="all"?ORDER_STATUSES:CURRENT_STATUSES;
    const filter={archivedAt:null,status:{$in:statuses}};
    if(status!==undefined){if(!ORDER_STATUSES.includes(status))return fail(res,400,"Invalid status");filter.status=status;}
    if(date!==undefined){if(typeof date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(date))return fail(res,400,"Invalid date");filter.deliveryDate=date;}
    if(courierId!==undefined){if(typeof courierId!=="string"||!isValidId(courierId))return fail(res,400,"Invalid courier");filter.courier=courierId;}
    if(bookedDate!==undefined){
      if(!validDate(bookedDate))return fail(res,400,'تاريخ الطلب غير صحيح');
      filter.createdAt={$gte:cairoDayStart(bookedDate),$lt:cairoDayStart(shiftDay(bookedDate,1))};
    }
    if(overdue==="true"){if(status!==undefined&&!CURRENT_STATUSES.includes(status))return fail(res,400,"Invalid overdue status");filter.status=status??{$in:CURRENT_STATUSES};filter.deliveryDate={$lt:new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Cairo",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date())};}
    const { skip, limit } = pageParams(req.query);

    const [orders, currentCount, finishedCount] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      Order.countDocuments({ archivedAt:null, status: { $in: CURRENT_STATUSES } }),
      Order.countDocuments({ archivedAt:null, status: { $in: FINISHED_STATUSES } }),
    ]);

    const courierIds=[...new Set(orders.filter(order=>order.courier).map(order=>String(order.courier)))];
    const couriers=courierIds.length?await User.find({_id:{$in:courierIds}}).select("username displayName").lean():[];
    const names=new Map(couriers.map(courier=>[String(courier._id),courier.displayName||courier.username]));
    const rows=orders.map(order=>({...order.toJSON(),courierName:names.get(String(order.courier))}));
    const forPrint=req.query.print==='1';
    if(forPrint)res.set('Cache-Control','no-store');
    const visibleRows=forPrint?await attachGuestContacts(rows):rows;
    res.json({ success: true, orders:visibleRows, currentCount, finishedCount });
  } catch (error) {
    serverError(res, error, "getAllOrders");
  }
};

export const updateOrderStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const {status:next,expectedStatus}=req.body??{};
    const order = isValidId(id) ? await Order.findOne({_id:id,archivedAt:null}) : null;
    if (!order) return fail(res, 404, "الطلب غير موجود");

    if (expectedStatus!==undefined&&expectedStatus!==order.status) return fail(res,409,"حالة الطلب اتغيرت، حدّث الصفحة");
    if (!(ADMIN_TRANSITIONS[order.status] || []).includes(next)) {
      return fail(res, 400, "لا يمكن تغيير حالة الطلب إلى هذه الحالة");
    }
    if (!(await transition(order, next, "admin"))) {
      return fail(res, 409, "حالة الطلب اتغيرت، حدّث الصفحة");
    }
    const msg = CUSTOMER_STATUS_MESSAGES[next];
    if (msg && order.user) {
      await notifyUser(order.user, {
        title: msg.title,
        body: msg.body.replace("#{n}", `#${order.orderNumber}`),
        orderId: order._id,
      });
    }
    res.json({ success: true, message: "تم تحديث حالة الطلب", order: await Order.findById(id) });
  } catch (error) {
    serverError(res, error, "updateOrderStatus");
  }
};


export async function archiveOrder(req,res){
 try{
  const {id}=req.params;
  const order=isValidId(id)?await Order.findOne({_id:id,archivedAt:null}):null;
  if(!order)return fail(res,404,"الطلب غير موجود");
  if(order.status==='out_for_delivery'&&req.body?.expectedStatus!==order.status)
   return fail(res,409,"الطلب خرج للتوصيل. حدّث الصفحة وأكّد حذفه من قائمة الأدمن.");
  if(req.body?.expectedStatus!==undefined&&req.body.expectedStatus!==order.status)
   return fail(res,409,"حالة الطلب اتغيرت، حدّث الصفحة");

  const cancel=CUSTOMER_CANCELLABLE.includes(order.status);
  const changed=cancel
   ?await transition(order,"cancelled","admin",true)
   :(await Order.updateOne({_id:id,status:order.status,archivedAt:null},{$set:{archivedAt:new Date()}})).modifiedCount;
  if(!changed)return fail(res,409,"حالة الطلب اتغيرت، حدّث الصفحة");
  if(cancel&&order.user)await notifyUser(order.user,{
   title:"تم إلغاء الطلب",body:`تم إلغاء طلبك #${order.orderNumber}`,orderId:order._id,
  }).catch(()=>{});
  return res.json({success:true,message:"تم حذف الطلب من قائمة الأدمن"});
 }catch(error){serverError(res,error,"archiveOrder");}
}

export async function bulkOrderStatus(req,res){
 try{
  const {status,date,bookedDate}=req.body??{};
  const previous=status==='prepared'?'preparing':status==='out_for_delivery'?'prepared':null;
  if(!previous||(date!==undefined&&!validDate(date))||(bookedDate!==undefined&&!validDate(bookedDate)))return fail(res,400,'بيانات التحديث غير صحيحة');
  const filter={archivedAt:null,status:previous};
  if(date)filter.deliveryDate=date;
  if(bookedDate)filter.createdAt={$gte:cairoDayStart(bookedDate),$lt:cairoDayStart(shiftDay(bookedDate,1))};
  const rows=await Order.find(filter).select('user orderNumber').lean();
  const at=new Date();
  const result=await Order.updateMany({...filter,_id:{$in:rows.map(row=>row._id)}},{$set:{status},$push:{statusHistory:{status,at}}});
  res.json({success:true,message:'تم تحديث '+result.modifiedCount+' طلب'});
  const changed=await Order.find({_id:{$in:rows.map(row=>row._id)},statusHistory:{$elemMatch:{status,at}}}).select('user orderNumber').lean();
  const message=CUSTOMER_STATUS_MESSAGES[status];
  await Promise.allSettled(changed.filter(row=>row.user).map(row=>notifyUser(row.user,{title:message.title,body:message.body.replace('#{n}','#'+row.orderNumber),orderId:row._id})));
 }catch(error){if(!res.headersSent)serverError(res,error,'bulkOrderStatus');}
}
