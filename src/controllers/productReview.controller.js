import mongoose from "mongoose";
import { createHash } from "node:crypto";
import Product from "../models/product.model.js";
import Order from "../models/order.model.js";
import { checkoutPhone } from "../utils/checkoutAddress.js";
import { guestPhoneFingerprint } from "../utils/guestContact.js";
import User from "../models/user.model.js";
import { publicCache } from "../lib/publicCache.js";
import ProductReview from "../models/productReview.model.js";

const PAGE_SIZE = 10;
const publicFields = "_id rating comment updatedAt adminReply";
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

function publicReview({ _id, rating, comment, updatedAt, adminReply }, author) {
  return {
    id: createHash("sha256").update(_id).digest("hex"),
    authorName: publicAuthorName(author),
    authorAvatar: publicAuthorAvatar(author),
    rating, comment, updatedAt,
    ...(adminReply ? { adminReply } : {}),
  };
}

function reviewAuthorId(review) {
  return /^[a-f0-9]{24}:[a-f0-9]{24}$/i.test(review._id) ? review._id.slice(25) : null;
}

async function reviewAuthors(reviews) {
  const authorIds = [...new Set(reviews.map(reviewAuthorId).filter(Boolean))];
  const authors = authorIds.length ? await User.find({
    _id: { $in: authorIds }, role: "customer", disabled: { $ne: true }, archivedAt: null,
  }).select(authorFields).lean() : [];
  return new Map(authors.map(author => [String(author._id), author]));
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
    const byId = await reviewAuthors(reviews);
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

function validatedReview(body) {
  const { rating, comment } = body ?? {};
  const cleanComment = typeof comment === "string" ? comment.trim() : "";
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !cleanComment || cleanComment.length > 1000) return null;
  return { rating, comment: cleanComment };
}

const reviewValidationMessage = "اختار من نجمة إلى 5 نجوم، واكتب تعليقًا من 1 إلى 1000 حرف.";

async function writeProductReview(product, key, fields, author) {
  const filter = { _id: key };
  const change = { $set: { product, authorName: publicAuthorName(author), ...fields } };
  const options = { new: true, runValidators: true };
  let review;
  try {
    review = await ProductReview.findOneAndUpdate(filter, change, { ...options, upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    review = await ProductReview.findOneAndUpdate(filter, change, options);
  }
  await publicCache.invalidate("catalog", "search");
  return publicReview(review, author);
}

export async function saveProductReview(req, res, next) {
  if (req.user.role !== "customer") return res.status(403).json({ message: "إضافة تقييم متاحة لحسابات العملاء فقط." });
  const fields = validatedReview(req.body);
  if (!fields) return res.status(400).json({ message: reviewValidationMessage });
  try {
    if (!(await activeProduct(req.params.id))) return res.status(404).json({ message: "المنتج غير متاح." });
    const product = new mongoose.Types.ObjectId(req.params.id);
    const review = await writeProductReview(product, product.toHexString() + ":" + req.user._id, fields, req.user);
    return res.json({ review });
  } catch (error) {
    return next(error);
  }
}

export function validateGuestReview(req, res, next) {
  const { phone, orderNumber } = req.body ?? {};
  const normalizedPhone = typeof phone === "string" && phone.length <= 32 ? checkoutPhone(phone) : "";
  const reference = typeof orderNumber === "string" && orderNumber.length <= 32
    ? orderNumber.trim().replace(/[٠-٩۰-۹]/g, d => String(d.charCodeAt(0) - (d <= "٩" ? 1632 : 1776)))
    : "";
  const match = /^(?:#?LT-)?([0-9]{1,15})$/i.exec(reference);
  if (!/^01[0125]\d{8}$/.test(normalizedPhone) || !match || Number(match[1]) < 1) {
    return res.status(400).json({ message: "اكتب رقم الموبايل المسجّل على الطلب ورقم الطلب من الفاتورة." });
  }
  const fields = validatedReview(req.body);
  if (!fields) return res.status(400).json({ message: reviewValidationMessage });
  if (!process.env.JWT_ACCESS_SECRET) return res.status(503).json({ message: "تقييم الضيوف غير متاح مؤقتًا." });
  req.guestReview = { orderNumber: Number(match[1]), fingerprint: guestPhoneFingerprint(normalizedPhone), fields };
  return next();
}

export async function saveGuestProductReview(req, res, next) {
  const { orderNumber, fingerprint, fields } = req.guestReview;
  res.set("Cache-Control", "no-store");
  try {
    const id = req.params.id;
    if (!(await activeProduct(id))) return res.status(404).json({ message: "المنتج غير متاح." });
    const product = new mongoose.Types.ObjectId(id);
    const eligible = await Order.exists({
      orderNumber, source: "guest", guestPhoneHash: fingerprint, archivedAt: null,
      status: { $ne: "cancelled" }, "items.product": product,
    });
    if (!eligible) return res.status(404).json({ message: "مقدرناش نطابق الطلب. راجع رقم الموبايل ورقم الطلب واتأكد إن المنتج موجود في الفاتورة." });

    // One review per product and verified guest phone, without storing a raw phone or order reference.
    const productKey = product.toHexString();
    const guestKey = createHash("sha256").update("lotta:review-guest:v1:" + productKey + ":" + fingerprint).digest("hex");
    const review = await writeProductReview(product, productKey + ":guest:" + guestKey, fields);
    return res.json({ review });
  } catch (error) {
    return next(error);
  }
}

const ADMIN_PAGE_SIZE = 20;

export async function listAdminProductReviews(req, res, next) {
  const page = Number(req.query.page ?? 1);
  if (!Number.isInteger(page) || page < 1 || page > 1000) {
    return res.status(400).json({ message: "رقم الصفحة غير صالح." });
  }
  try {
    const rows = await ProductReview.find().select(publicFields + " product")
      .sort({ updatedAt: -1, _id: -1 }).skip((page - 1) * ADMIN_PAGE_SIZE)
      .limit(ADMIN_PAGE_SIZE + 1).lean();
    const reviews = rows.slice(0, ADMIN_PAGE_SIZE);
    const productIds = [...new Set(reviews.map(review => String(review.product)))];
    const [authors, products] = await Promise.all([
      reviewAuthors(reviews),
      Product.find({ _id: { $in: productIds } }).select("name").lean(),
    ]);
    const productNames = new Map(products.map(product => [String(product._id), product.name]));
    return res.json({
      reviews: reviews.map(review => ({
        ...publicReview(review, authors.get(reviewAuthorId(review))),
        moderationKey: review._id,
        productId: String(review.product),
        productName: productNames.get(String(review.product)) ?? "منتج غير متاح",
      })),
      hasMore: page < 1000 && rows.length > ADMIN_PAGE_SIZE,
    });
  } catch (error) {
    return next(error);
  }
}

function moderationFilter(key) {
  return /^[a-f0-9]{24}:(?:[a-f0-9]{24}|guest:[a-f0-9]{64})$/i.test(key)
    ? { _id: key } : null;
}

export async function replyToProductReview(req, res, next) {
  const filter = moderationFilter(req.params.key);
  if (!filter) return res.status(404).json({ message: "التقييم غير موجود." });
  const reply = typeof req.body?.reply === "string" ? req.body.reply.trim() : "";
  if (!reply || reply.length > 1000) {
    return res.status(400).json({ message: "اكتب رد من 1 إلى 1000 حرف." });
  }
  try {
    const result = await ProductReview.updateOne(filter, { $set: { adminReply: reply } },
      { runValidators: true, timestamps: false });
    if (!result.matchedCount) return res.status(404).json({ message: "التقييم غير موجود." });
    return res.json({ message: "تم نشر رد لقطة." });
  } catch (error) {
    return next(error);
  }
}

export async function deleteProductReview(req, res, next) {
  const filter = moderationFilter(req.params.key);
  if (!filter) return res.status(404).json({ message: "التقييم غير موجود." });
  try {
    const result = await ProductReview.deleteOne(filter);
    if (!result.deletedCount) return res.status(404).json({ message: "التقييم غير موجود." });
    await publicCache.invalidate("catalog", "search");
    return res.json({ message: "تم حذف التقييم." });
  } catch (error) {
    return next(error);
  }
}
