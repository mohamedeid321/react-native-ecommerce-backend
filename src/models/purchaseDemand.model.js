import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  _id: {type:String, required:true},
  orderCount: {type:Number, required:true},
  items: {type:[mongoose.Schema.Types.Mixed], required:true},
  totals: {type:mongoose.Schema.Types.Mixed, required:true},
  finalizedAt: {type:Date, required:true},
}, {versionKey:false});

export default mongoose.models.PurchaseDemand || mongoose.model('PurchaseDemand', schema);
