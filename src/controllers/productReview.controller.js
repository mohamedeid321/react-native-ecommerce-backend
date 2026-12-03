import mongoose from "mongoose";
import { createHash } from "node:crypto";
import Product from "../models/product.model.js";
import ProductReview from "../models/productReview.model.js";

const PAGE_SIZE = 10;
const publicFields = "_id authorName rating comment updatedAt";

function publicReview({ _id, authorName, rating, comment, updatedAt }) {
  return {
    id: createHash("sha256").update(_id).digest("hex"),
    authorName, rating, comment, updatedAt,
  };
}

async function activeProduct(id) {
  return /^[a-f0-9]{24}$/i.test(id) && Product.exists({ _id: id, isActive: { $ne: false } });
}

export async function listProductReviews(req, res, next) {
  const { id } = req.params;
  const page = Number(req.query.page ?? 1);
  if (!Number.isInteger(page) || page < 1 || page > 1000) {
    return res.status(400).json({ message: "رقم الصفحة غير صالح." });
  }
  try {
    if (!(await activeProduct(id))) return res.status(404).json({ message: "المنتج غير متاح." });
    const product = new mongoose.Types.ObjectId(id);
    const [reviews, [summary]] = await Promise.all([
      ProductReview.find({ product }).select(publicFields)
        .sort({ updatedAt: -1, _id: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
      ProductReview.aggregate([
        { $match: { product } },
        { $group: { _id: null, count: { $sum: 1 }, average: { $avg: "$rating" } } },
      ]),
    ]);
    const count = summary?.count ?? 0;
    res.set("Cache-Control", "no-store");
    return res.json({
      reviews: reviews.map(publicReview),
      count,
      average: summary?.average ?? 0,
      hasMore: page < 1000 && page * PAGE_SIZE < count,
    });
  } catch (error) {
    return next(error);
  }
}

export async function saveProductReview(req, res, next) {
  if (req.user.role !== "customer") return res.status(403).json({ message: "إضافة تقييم متاحة لحسابات العملاء فقط." });
  const { rating, comment } = req.body ?? {};
  const cleanComment = typeof comment === "string" ? comment.trim() : "";
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !cleanComment || cleanComment.length > 1000) {
    return res.status(400).json({ message: "اختار من نجمة إلى 5 نجوم، واكتب تعليقًا من 1 إلى 1000 حرف." });
  }
  try {
    if (!(await activeProduct(req.params.id))) return res.status(404).json({ message: "المنتج غير متاح." });
    const product = new mongoose.Types.ObjectId(req.params.id);
    const key = { _id: product.toHexString() + ":" + req.user._id };
    const authorName = String(req.user.username ?? req.user.name ?? "").trim().split(/\s+/)[0].slice(0, 60) || "عميل لقطة";
    const change = { $set: { product, authorName, rating, comment: cleanComment } };
    const options = { new: true, runValidators: true };
    let review;
    try {
      review = await ProductReview.findOneAndUpdate(key, change, { ...options, upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
      review = await ProductReview.findOneAndUpdate(key, change, options);
    }
    return res.json({ review: publicReview(review) });
  } catch (error) {
    return next(error);
  }
}
