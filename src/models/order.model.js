import mongoose from "mongoose";
import { ORDER_STATUSES } from "../config/shop.js";

// الطلب بيحفظ نسخة (snapshot) من المنتجات والأسعار وقت الطلب
// عشان لو المنتج اتعدل أو اتمسح الفاتورة القديمة تفضل زي ما هي
const orderSchema = new mongoose.Schema(
  {
    orderNumber: { type: Number, required: true, unique: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: function(){return this.source!=='guest'}, index: true },
    guestPhoneHash: {type:String,select:false,index:true},
    guestContactExpiresAt: Date,
    deliveryPin: { type: new mongoose.Schema({lat:Number,lng:Number},{_id:false}), select:false },
    requiresPhoneConfirmation: Boolean,
    dailyRepeatCount: Number,
    trackingCodeOffset: {type:Number,select:false},
    accountPhone: {type:String,select:false,index:true},
    source: { type: String, enum: ['guest', 'account'], default: 'account' },
    items: [
      {
        _id: false,
        product: { type: mongoose.Schema.Types.ObjectId, ref: "Product" },
        name: { type: String, required: true },
        image: { type: String, default: "" },
        unit: { type: String, default: "" },
        unitPrice: { type: Number, required: true }, // بعد الخصم وقت الطلب
        quantity: { type: Number, required: true, min: 0.001, max: 99 },
        stockDebited: Boolean,
        lineTotal: { type: Number, required: true },
      },
    ],
    courier: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    archivedAt: { type: Date, select: false },
    assignedAt: Date,
    routeSequence: { type: Number, min: 1, max: 10000 },
    courierDeliveredAt: Date,
    collectedAmount: { type: Number, min: 0 },
    approvedAt: Date,
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    checkoutKey: { type: String, maxlength: 128, select: false },
    deliverySlot: {type:Number,enum:[16,17,18,19,20,21]},
    deliveryWindow: {type:new mongoose.Schema({startMinute:{type:Number,required:true},endMinute:{type:Number,required:true}},{_id:false})},
    deliveryDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/, index: true },
    paymentMethod: { type: String, enum: ["cod"], default: "cod" },
    paymentStatus: { type: String, enum: ["pending", "paid"], default: "pending" },
    subtotal: { type: Number, required: true },
    deliveryFee: { type: Number, required: true },
    total: { type: Number, required: true },
    delivery: {
      city: String,
      governorate: String,
      neighborhood: Number,
      building: String,
      apartment: String,
      floor: String,
      street: String,
      landmark: String,
      phone1: String,
      phone2: String,
      whatsapp: String,
    },
    customer: { username: String, email: String }, // للعرض عند الـ admin
    status: { type: String, enum: ORDER_STATUSES, default: "placed", index: true },
    statusHistory: [{ _id: false, status: String, at: { type: Date, default: Date.now } }],
    cancelledBy: { type: String, enum: ["customer", "admin", ""], default: "" },
  },
  { timestamps: true },
);

orderSchema.index({"delivery.phone1":1});
orderSchema.index({ createdAt: -1 });
orderSchema.index({courier:1,deliveryDate:1,status:1});
orderSchema.index({user:1,checkoutKey:1},{unique:true,partialFilterExpression:{checkoutKey:{$type:"string"}}});
orderSchema.set("toJSON",{transform(doc,ret){delete ret.checkoutKey;delete ret.trackingCodeOffset;delete ret.guestPhoneHash;delete ret.accountPhone;return ret;}});

export default mongoose.models.Order || mongoose.model("Order", orderSchema);

