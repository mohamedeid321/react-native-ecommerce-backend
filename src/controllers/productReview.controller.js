import mongoose from "mongoose";
import { createHash } from "node:crypto";
import Product from "../models/product.model.js";
import User from "../models/user.model.js";
import ProductReview from "../models/productReview.model.js";

const PAGE_SIZE = 10;
const publicFields = "_id rating comment updatedAt";
const authorFields = "displayName username profileImage";

function publicAuthorName(author) {
  for (const value of [author?.displayName, author?.username?.trim().split(/\s+/)[0]]) {
    const name = typeof value === "string" ? value.trim() : "";
    if (name && !name.includes("@") && !/^google[-_ ]?[a-f0-9]{8,}$/i.test(name)) {
      return name.slice(0, 60);
    }
  }
  return "ضيف";
}

function publicAuthorAvatar(author) {
  if (!author?.profileImage) return null;
  try {
    const url = new URL(author.profileImage);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const uploadedPhoto = url.hostname === "res.cloudinary.com" && url.pathname.includes("/image/upload/");
    const generatedAvatar = url.hostname === "api.dicebear.com" && url.pathname === "/9.x/shapes/svg";
    return uploadedPhoto || generatedAvatar ? url.href : null;
  } catch {
    return null;
  }
}

function publicReview({ _id, rating, comment, updatedAt }, author) {
  return {
    id: createHash("sha256").update(_id).digest("hex"),
    authorName: publicAuthorName(author),
    authorAvatar: publicAuthorAvatar(author),
    rating, comment, updatedAt,
  };
}

function reviewAuthorId(review) {
  return /^[a-f0-9]{24}:[a-f0-9]{24}$/i.test(review._id) ? review._id.slice(25) : null;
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
    const authorIds = [...new Set(reviews.map(reviewAuthorId).filter(Boolean))];
    const authors = authorIds.length ? await User.find({
      _id: { $in: authorIds }, role: "customer", disabled: { $ne: true }, archivedAt: null,
    }).select(authorFields).lean() : [];
    const byId = new Map(authors.map(author => [String(author._id), author]));
    const count = summary?.count ?? 0;
    res.set("Cache-Control", "no-store");
    return res.json({
      reviews: reviews.map(review => publicReview(review, byId.get(reviewAuthorId(review)))),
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
    const authorName = publicAuthorName(req.user);
    const change = { $set: { product, authorName, rating, comment: cleanComment } };
    const options = { new: true, runValidators: true };
    let review;
    try {
      review = await ProductReview.findOneAndUpdate(key, change, { ...options, upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
      review = await ProductReview.findOneAndUpdate(key, change, options);
    }
    return res.json({ review: publicReview(review, req.user) });
  } catch (error) {
    return next(error);
  }
}
