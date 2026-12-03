import mongoose from "mongoose";

const productReviewSchema = new mongoose.Schema({
  // The built-in unique _id index enforces one review per customer and product.
  _id: { type: String, required: true },
  product: { type: mongoose.Schema.Types.ObjectId, required: true, ref: "Product" },
  adminReply: { type: String, trim: true, maxlength: 1000 },
  authorName: { type: String, required: true, maxlength: 60 },
  rating: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
  comment: { type: String, required: true, trim: true, maxlength: 1000 },
}, { timestamps: true });

productReviewSchema.index({ product: 1, updatedAt: -1, _id: -1 });

productReviewSchema.index({ updatedAt: -1, _id: -1 });

export default mongoose.model("ProductReview", productReviewSchema);
