import {CURRENT_STATUSES,ORDER_STATUSES} from "../config/shop.js";
import {hasAdminPermission} from '../config/adminPermissions.js';
import {attachGuestContacts} from '../utils/guestContact.js';
import mongoose from 'mongoose';
import {getRedis} from "../lib/redis.js";
import {createSessionStore} from "../lib/sessionStore.js";
import Order from "../models/order.model.js";
import User from "../models/user.model.js";
import {fail,isValidId,serverError} from "../utils/http.js";
import {notifyUser} from "../utils/notify.js";
const today=()=>new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Cairo",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
export const listCouriers=async(req,res)=>{
 try{res.json({success:true,couriers:await User.find({role:"delivery",archivedAt:null}).select(hasAdminPermission(req.user,"couriers.read","couriers.create","couriers.edit","couriers.delete")?"username displayName profileImage email phone disabled":"username displayName profileImage disabled").limit(200)});}catch(e){serverError(res,e,"listCouriers");}
};
export const assignCourier=async(req,res)=>{
 try{
 const {id}=req.params,{courierId,routeSequence}=req.body??{};
 if(routeSequence!==undefined&&(!Number.isInteger(routeSequence)||routeSequence<1||routeSequence>10000))return fail(res,400,"Invalid route sequence");
 if(!isValidId(id)||!isValidId(courierId))return fail(res,400,"Invalid ID");
 const order=await mongoose.connection.transaction(async session=>{
  const courier=await User.findOneAndUpdate({_id:courierId,role:"delivery",archivedAt:null,disabled:{$ne:true}},{$inc:{__v:1}},{session});
  if(!courier)return null;
  return Order.findOneAndUpdate({_id:id,archivedAt:null,status:{$in:CURRENT_STATUSES},courierDeliveredAt:null},{$set:{courier:courierId,assignedAt:new Date(),...(routeSequence===undefined?{}:{routeSequence})}},{new:true,session});
 });
 if(!order)return fail(res,409,"Order cannot be assigned");
 res.json({success:true,order});
 }catch(e){serverError(res,e,"assignCourier");}
};
export const listCourierOrders=async(req,res)=>{
 try{
 const localToday=today(),date=req.query.date??localToday;
 if(typeof date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(date))return fail(res,400,"Invalid date");
 const filter={courier:req.user._id,deliveryDate:date};
 if(req.query.overdue==="true"){filter.deliveryDate={$lt:today()};filter.status={$in:CURRENT_STATUSES};}
 if(req.query.status!==undefined){if(!ORDER_STATUSES.includes(req.query.status))return fail(res,400,"Invalid status");if(req.query.overdue==="true"&&["delivered","cancelled"].includes(req.query.status))return fail(res,400,"Invalid overdue status");filter.status=req.query.status;}
 if(req.query.history==='true'){delete filter.deliveryDate;filter.status='delivered';}
 else if(req.query.scope==='assigned'&&req.query.date===undefined&&req.query.status===undefined&&req.query.overdue!=='true'){
  delete filter.deliveryDate;
  filter.$or=[{status:{$in:CURRENT_STATUSES}},{status:'delivered',deliveryDate:localToday}];
 }
 const page=Math.min(10000,Math.max(1,parseInt(req.query.page)||1));
 const orders=await Order.find(filter).select('+deliveryPin').sort(req.query.history==='true'?{approvedAt:-1,_id:-1}:{deliveryDate:1,routeSequence:1,createdAt:1}).skip((page-1)*50).limit(50);
 res.json({success:true,orders:await attachGuestContacts(orders),page});
 }catch(e){serverError(res,e,"listCourierOrders");}
};
export const reportDelivered=async(req,res)=>{
 try{
 const {id}=req.params,{collectedAmount}=req.body;
 if(!isValidId(id)||typeof collectedAmount!=="number"||!Number.isFinite(collectedAmount)||collectedAmount<0)return fail(res,400,"Invalid delivery");
 const order=await Order.findOneAndUpdate({_id:id,courier:req.user._id,status:"out_for_delivery",courierDeliveredAt:null,total:collectedAmount},{$set:{courierDeliveredAt:new Date(),collectedAmount}},{new:true});
 if(!order)return fail(res,409,"Delivery cannot be recorded");
 res.json({success:true,order});
 }catch(e){serverError(res,e,"reportDelivered");}
};
export const approveDelivery=async(req,res)=>{
 try{
 if(!isValidId(req.params.id))return fail(res,400,"Invalid ID");
 const order=await Order.findOneAndUpdate({_id:req.params.id,status:"out_for_delivery",courierDeliveredAt:{$type:"date"},$expr:{$eq:["$collectedAmount","$total"]}},{$set:{status:"delivered",paymentStatus:"paid",approvedAt:new Date(),approvedBy:req.user._id},$push:{statusHistory:{status:"delivered",at:new Date()}}},{new:true});
 if(!order)return fail(res,409,"Delivery cannot be approved");
 if(order.user)await notifyUser(order.user,{title:"تم تسليم طلبك",body:"تم تأكيد تسليم طلبك",orderId:order._id}).catch(()=>{});
 res.json({success:true,order});
 }catch(e){serverError(res,e,"approveDelivery");}
};

export const createCourier=async(req,res)=>{
 try{
 const {username,email,phone,password}=req.body??{};
 if(typeof username!=="string"||username.trim().length<3||username.length>80||typeof email!=="string"||email.length>254||!/^\S+@\S+\.\S+$/.test(email)||typeof phone!=="string"||!/^\+201[0125]\d{8}$/.test(phone)||typeof password!=="string"||password.length<12||Buffer.byteLength(password)>72)return fail(res,400,"Invalid courier details");
 const user=await User.create({username:username.trim(),email:email.trim().toLowerCase(),phone,password,role:"delivery",archivedAt:null});
 res.status(201).json({success:true,courier:{id:user.id,username:user.username,email:user.email,phone:user.phone,role:user.role}});
 }catch(e){if(e.code===11000)return fail(res,409,"Account already exists");serverError(res,e,"createCourier");}
};

export const setCourierDisabled=async(req,res)=>{
 try{
 const {id}=req.params,{disabled}=req.body??{};
 if(!isValidId(id)||typeof disabled!=="boolean")return fail(res,400,"Invalid courier status");
 const courier=await User.findOne({_id:id,role:"delivery",archivedAt:null});
 if(!courier)return fail(res,404,"Courier not found");
 // Revoke before enabling; disable in Mongo first so access fails even if Redis is unavailable.
 if(disabled)await User.updateOne({_id:id,role:"delivery",archivedAt:null},{$set:{disabled:true}});
 await createSessionStore(getRedis()).revokeAll(courier.id);
 if(!disabled)await User.updateOne({_id:id,role:"delivery",archivedAt:null},{$set:{disabled:false}});
 return res.json({success:true,disabled});
 }catch(e){serverError(res,e,"setCourierDisabled");}
};

export async function updateCourier(req,res){
 const {username,email,password,phone,profileImage}=req.body??{};
 if(!isValidId(req.params.id)||typeof username!=="string"||username.trim().length<3||username.length>80||
   typeof email!=="string"||email.length>254||!/^\S+@\S+\.\S+$/.test(email)||
   typeof phone!=="string"||!/^\+201[0125]\d{8}$/.test(phone)||
   (password!==undefined&&(typeof password!=="string"||password.length<12||Buffer.byteLength(password)>72))||
   (profileImage!==undefined&&(typeof profileImage!=="string"||profileImage.length>65000||(profileImage!==""&&!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(profileImage)))))return fail(res,400,"Invalid courier details");
 try{
   const user=await User.findOne({_id:req.params.id,role:"delivery",archivedAt:null});
   if(!user)return fail(res,404,"Courier not found");
   const normalized=email.trim().toLowerCase();
   if(password||user.email!==normalized||user.phone!==phone)await createSessionStore(getRedis()).revokeAll(user.id);
   Object.assign(user,{username:username.trim(),displayName:username.trim(),email:normalized,phone});
   if(password)user.password=password;
   if(profileImage!==undefined)user.profileImage=profileImage;
   await user.save();
   return res.json({success:true});
 }catch(e){if(e.code===11000)return fail(res,409,"Account already exists");return serverError(res,e,"updateCourier");}
}

export async function removeCourier(req,res){
 const id=req.params.id;
 if(!isValidId(id))return res.sendStatus(404);
 const result=await mongoose.connection.transaction(async session=>{
  const courier=await User.findOneAndUpdate({_id:id,role:'delivery',archivedAt:null},{$set:{archivedAt:new Date(),disabled:true}},{session});
  if(!courier)return 'missing';
  if(await Order.exists({courier:id,status:{$in:CURRENT_STATUSES}}).session(session)){
   await User.updateOne({_id:id},{$set:{disabled:courier.disabled},$unset:{archivedAt:1}},{session});
   return 'assigned';
  }
  return 'removed';
 });
 if(result==='missing')return res.sendStatus(404);
 if(result==='assigned')return fail(res,409,'انقل طلبات المندوب الحالية لمندوب تاني الأول');
 await createSessionStore(getRedis()).revokeAll(id).catch(()=>{});
 return res.sendStatus(204);
}

export async function autoAssignOrders(req,res){
 try{
  const {date}=req.body??{};
  if(date!==undefined&&!/^\d{4}-\d{2}-\d{2}$/.test(date))return fail(res,400,'تاريخ غير صحيح');
  const count=await mongoose.connection.transaction(async session=>{
   const couriers=await User.find({role:'delivery',archivedAt:null,disabled:{$ne:true}}).sort({_id:1}).select('_id').session(session).lean();
   if(!couriers.length)return null;
   const filter={archivedAt:null,courier:null,status:{$in:['placed','preparing','prepared']},...(date?{deliveryDate:date}:{})};
   const orders=await Order.find(filter).sort({'delivery.city':1,'delivery.neighborhood':1,_id:1}).select('_id').session(session).lean();
   if(!orders.length)return 0;
   const changes=[];
   let offset=0;
   for(let i=0;i<couriers.length&&offset<orders.length;i++){
    const size=Math.floor(orders.length/couriers.length)+(i<orders.length%couriers.length?1:0);
    const courier=await User.findOneAndUpdate({_id:couriers[i]._id,role:'delivery',archivedAt:null,disabled:{$ne:true}},{$inc:{__v:1}},{session});
    if(!courier)throw Error('Courier changed during dispatch');
    for(const order of orders.slice(offset,offset+size))changes.push({updateOne:{filter:{...filter,_id:order._id},update:{$set:{courier:courier._id,assignedAt:new Date()}}}});
    offset+=size;
   }
   return (await Order.bulkWrite(changes,{session})).modifiedCount;
  });
  if(count===null)return fail(res,409,'لا يوجد مناديب نشطون');
  res.json({success:true,message:count?'تم توزيع '+count+' طلب':'لا توجد طلبات بانتظار التوزيع'});
 }catch(error){serverError(res,error,'autoAssignOrders');}
}
