import { withRatingSummaries } from "../lib/productRatingSummary.js";
import {publicCache} from "../lib/publicCache.js";
import {createSingleFlight} from "../utils/singleFlight.js";
import Product, { CATEGORY_IDS } from "../models/product.model.js";
import Category from "../models/category.model.js";
import cloudinary from "../lib/cloudinary.js";
import streamifier from "streamifier";
import mongoose from "mongoose";

// ---------- دوال مساعدة ----------

// رفع ملف (Buffer) على Cloudinary
const uploadFile = (file) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: "products" }, // اسم المجلد في Cloudinary
      (error, result) => (result ? resolve(result) : reject(error)),
    );
    streamifier.createReadStream(file.buffer).pipe(stream);
  });

// مسح صورة من Cloudinary بالـ URL (مبترميش error)
const deleteCloudinaryImage = async (url) => {
  if (!url || url.startsWith('/assets/')) return;
  try {
    const publicId = url.split("/").pop().split(".")[0];
    await cloudinary.uploader.destroy(`products/${publicId}`);
  } catch (error) {
    console.log("error deleting image from cloudinary", error.message);
  }
};

// "" أو undefined => undefined، غير كده => رقم (ممكن يبقى NaN لو الكلام مش رقم)
const parseNumber = (value) =>
  value === undefined || value === null || String(value).trim() === ""
    ? undefined
    : Number(value);

// بيتحقق من القيم اللي اتبعتت بس (الرسائل بالعربي لأنها بتظهر للـ admin)
const getCatalogPicture = (key) => {
  const pictures = { kiwi: '/assets/products-hd/lotta-kiwi.webp', eshta: '/assets/products-hd/lotta-eshta.webp' };
  return Object.hasOwn(pictures, key) ? pictures[key] : undefined;
};
const purchasableField = (value) => value === 'true' || value === true ? true : value === 'false' || value === false ? false : undefined;

const calculateDiscount = (price, salePrice) => 100 * (1 - salePrice / price);
const invalidSalePrice = (reference, sale) => !Number.isFinite(sale) || sale <= 0 || sale > reference;

const validateFields = async ({ price, discount, stock, category, minimumQuantity, maximumQuantity, stockMode }) => {
  if (price !== undefined && !(Number.isFinite(price) && price > 0)) {
    return "السعر لازم يكون رقم أكبر من صفر";
  }
  if (
    discount !== undefined &&
    !(Number.isFinite(discount) && discount >= 0 && discount <= 100)
  ) {
    return "نسبة الخصم لازم تكون رقم من 0 إلى 100";
  }
  if (
    stock !== undefined &&
    !(Number.isFinite(stock) && stock >= 0)
  ) {
    return "المخزون لازم يكون رقم من صفر فأكتر";
  }
  if (stockMode !== undefined && !['on_demand','stock'].includes(stockMode)) {
    return 'طريقة إدارة المخزون غير صحيحة';
  }
  if (maximumQuantity !== undefined && (!Number.isInteger(maximumQuantity) || maximumQuantity < 1 || maximumQuantity > 99 || maximumQuantity < (minimumQuantity ?? 1))) {
    return 'أقصى كمية لازم تكون من ١ إلى ٩٩ وما تقلش عن أقل كمية';
  }
  if (minimumQuantity !== undefined && (!Number.isInteger(minimumQuantity) || minimumQuantity < 1 || minimumQuantity > 99)) {
    return "أقل كمية لازم تكون رقم صحيح من ١ إلى ٩٩";
  }
  if (category !== undefined && (typeof category !== "string" || (!CATEGORY_IDS.includes(category) && !(await Category.exists({slug:category,isActive:true}))))) {
    return "القسم غير صحيح";
  }
  return null;
};

// رد موحد للأخطاء
const sendError = (res, error, label) => {
  if (error?.name === "ValidationError") {
    const first = Object.values(error.errors)[0];
    return res
      .status(400)
      .json({ success: false, message: first?.message || "بيانات غير صحيحة" });
  }
  console.error(`Error in ${label} controller:`, error);
  return res
    .status(500)
    .json({ success: false, message: "Server error" });
};

// ---------- الـ controllers ----------

export const createProduct = async (req, res) => {
  const uploadedUrls = []; // لو حصل خطأ بعد الرفع نمسح الصور من Cloudinary
  try {
    const { name, description, category } = req.body;
    const unit = (req.body.unit || "").trim();
    const price = parseNumber(req.body.price);
    const salePrice = parseNumber(req.body.salePrice);
    if (salePrice !== undefined && invalidSalePrice(price, salePrice)) return res.status(400).json({message:"سعر البيع لازم يكون أكبر من صفر ولا يتجاوز سعر قبل الخصم"});
    const discount = salePrice === undefined ? (parseNumber(req.body.discount) ?? 0) : calculateDiscount(price, salePrice);
    const minimumQuantity = parseNumber(req.body.minimumQuantity);
    const maximumQuantity = parseNumber(req.body.maximumQuantity) ?? 20;
    const stock = parseNumber(req.body.stock) ?? 0;
    const stockMode = req.body.stockMode;

    const catalogPicture = getCatalogPicture(req.body.catalogPicture);
    const imageFile = req.files?.image?.[0];
    const detailFile = req.files?.detailImage?.[0];

    // 1. كل البيانات الأساسية موجودة
    if (!name?.trim() || !description?.trim() || price === undefined || !category) {
      return res.status(400).json({
        success: false,
        message: "كل البيانات مطلوبة (الاسم والوصف والسعر والقسم)",
      });
    }

    // 2. القيم صحيحة
    const purchasePrice = parseNumber(req.body.purchasePrice);
    if (purchasePrice !== undefined && (!Number.isFinite(purchasePrice) || purchasePrice < 0)) return res.status(400).json({message:'Invalid purchase price'});
    const invalid = await validateFields({ price, discount, stock, category, minimumQuantity, maximumQuantity, stockMode });
    if (invalid) {
      return res.status(400).json({ success: false, message: invalid });
    }

    // 3. صورة الكارت إجبارية (صورة التفاصيل اختيارية)
    if (!imageFile && !catalogPicture) {
      return res
        .status(400)
        .json({ success: false, message: "صورة المنتج مطلوبة" });
    }

    // 4. رفع الصور
    const imageUpload = imageFile ? await uploadFile(imageFile) : null;
    if (imageUpload) uploadedUrls.push(imageUpload.secure_url);

    let detailImageUrl = "";
    if (detailFile) {
      const detailUpload = await uploadFile(detailFile);
      detailImageUrl = detailUpload.secure_url;
      uploadedUrls.push(detailImageUrl);
    }

    const extra = req.files?.extraImage?.[0];
    const extraUrl = extra ? (await uploadFile(extra)).secure_url : "";
    if(extraUrl) uploadedUrls.push(extraUrl);
    // 5. تخزين المنتج
    const newProduct = await Product.create({
      name: name.trim(),
      description: description.trim(),
      price,
      discount,
      category,
      unit,
      stock,
      stockMode,
      purchasePrice,
      minimumQuantity,
      maximumQuantity,
      purchasable: purchasableField(req.body.purchasable),
      image: imageUpload?.secure_url ?? catalogPicture,
      detailImage: detailImageUrl,
      extraImage: extraUrl,
    });

    uploadedUrls.length = 0;
    await publicCache.invalidate("catalog","search");
    return res.status(201).json({
      success: true,
      message: "Product created successfully",
      product: newProduct,
    });
  } catch (error) {
    await Promise.all(uploadedUrls.map(deleteCloudinaryImage));
    return sendError(res, error, "createProduct");
  }
};

const listFlight=createSingleFlight();
export const getAllProducts = async (req, res) => {
  try {
    const category = typeof req.query.category==="string"?req.query.category:undefined;
    const page = Math.min(10000,Math.max(parseInt(req.query.page) || 1, 1));
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 6, 1), 50); // حد أقصى 50

    // بناء كائن البحث (Query Filter)
    const filter = { isActive: { $ne: false } };
    if (category && category !== "all") {
      filter.category = category;
    }

    const skip = (page - 1) * limit;

    // الأحدث أولاً مع الفلترة والـ Pagination
    const sort=req.query.sort==="price_asc"?"price_asc":req.query.sort==="price_desc"?"price_desc":"latest";
    const key=JSON.stringify([category??"all",page,limit,sort]);
    const [products,totalProducts]=await listFlight(key,()=>publicCache.read("catalog",key,5000,async()=>{const [docs,total]=await Promise.all([
      Product.find(filter).sort(sort==="price_asc"?{price:1,_id:1}:sort==="price_desc"?{price:-1,_id:1}:{createdAt:-1,_id:-1}).skip(skip).limit(limit),
      Product.countDocuments(filter),
    ]);return [await withRatingSummaries(docs.map(p=>p.toJSON())),total];}));

    return res.status(200).json({
      success: true,
      currentPage: page,
      totalPages: Math.ceil(totalProducts / limit),
      totalProducts,
      products,
    });
  } catch (error) {
    console.error("Error in getAllProducts controller:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

export const getProductsByCategory = async (req, res) => {
  const { category } = req.params;
  try {
    const products = await Product.find({ category, isActive: { $ne: false } });
    res.json({ products: await withRatingSummaries(products.map(product => product.toJSON())) });
  } catch (error) {
    console.log("Error in getProductsByCategory controller", error.message);
    res.status(500).json({ message: "Server error" });
  }
};

export const getRecommendedProducts = async (req, res) => {
  try {
    const products = await Product.aggregate([
      { $match: { isActive: { $ne: false } } },
      { $sample: { size: 4 } },
      {
        $project: {
          _id: 1,
          name: 1,
          description: 1,
          image: 1,
          price: 1,
          stock: 1,
          stockMode: 1,
          minimumQuantity: 1,
          maximumQuantity: 1,
          purchasable: 1,
          discount: { $ifNull: ["$discount", 0] },
          unit: 1,
          // الـ aggregate مبيحسبش الـ virtuals فبنحسب finalPrice هنا
          finalPrice: {
            $round: [
              {
                $multiply: [
                  "$price",
                  {
                    $subtract: [
                      1,
                      { $divide: [{ $ifNull: ["$discount", 0] }, 100] },
                    ],
                  },
                ],
              },
              2,
            ],
          },
        },
      },
    ]);

    res.json(await withRatingSummaries(products));
  } catch (error) {
    console.log("Error in getRecommendedProducts controller", error.message);
    res.status(500).json({ message: "Server error" });
  }
};

export const getProductById = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }
    const product = await Product.findOne({ _id: req.params.id, isActive: { $ne: false } });
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }
    res.json({ success: true, product });
  } catch (error) {
    res
      .status(500)
      .json({ success: false, message: "Server error" });
  }
};

export const updateProduct = async (req, res) => {
  const newUrls = []; // صور اترفعت في الطلب ده (نمسحها لو حصل خطأ)
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    // الحقول المسموح تتعدل فقط (مش بنثق في أي حاجة تانية جاية من الـ body)
    const fields = {
      name: req.body.name?.trim(),
      description: req.body.description?.trim(),
      category: req.body.category,
      unit: req.body.unit?.trim(),
      price: parseNumber(req.body.price),
      discount: parseNumber(req.body.discount),
      stock: parseNumber(req.body.stock),
      stockMode: req.body.stockMode,
      purchasePrice: parseNumber(req.body.purchasePrice),
      minimumQuantity: parseNumber(req.body.minimumQuantity),
      maximumQuantity: parseNumber(req.body.maximumQuantity),
      purchasable: purchasableField(req.body.purchasable),
    };

    if (fields.purchasePrice !== undefined && (!Number.isFinite(fields.purchasePrice) || fields.purchasePrice < 0)) return res.status(400).json({message:'Invalid purchase price'});
    const salePrice = parseNumber(req.body.salePrice);
    const referencePrice = fields.price ?? product.price;
    if (salePrice !== undefined) {
      if (invalidSalePrice(referencePrice, salePrice)) return res.status(400).json({message:"سعر البيع لازم يكون أكبر من صفر ولا يتجاوز سعر قبل الخصم"});
      fields.discount = calculateDiscount(referencePrice, salePrice);
    }
    const invalid = await validateFields({...fields,minimumQuantity:fields.minimumQuantity??product.minimumQuantity,maximumQuantity:fields.maximumQuantity??product.maximumQuantity??20});
    if (invalid) {
      return res.status(400).json({ success: false, message: invalid });
    }

    Object.entries(fields).forEach(([key, value]) => {
      if (value !== undefined && value !== "") product[key] = value;
    });

    // صور جديدة اختيارية: نرفعها ونمسح القديمة بعد نجاح الحفظ
    const oldUrls = [];
    const imageFile = req.files?.image?.[0];
    const detailFile = req.files?.detailImage?.[0];

    if (imageFile) {
      const upload = await uploadFile(imageFile);
      newUrls.push(upload.secure_url);
      oldUrls.push(product.image);
      product.image = upload.secure_url;
    }
    if (detailFile) {
      const upload = await uploadFile(detailFile);
      newUrls.push(upload.secure_url);
      oldUrls.push(product.detailImage);
      product.detailImage = upload.secure_url;
    }

    if (req.files?.extraImage?.[0]) {
      const uploaded = await uploadFile(req.files.extraImage[0]);
      newUrls.push(uploaded.secure_url);
      oldUrls.push(product.extraImage);
      product.extraImage = uploaded.secure_url;
    }
    const updated = await product.save();
    newUrls.length = 0;
    await publicCache.invalidate("catalog","search");
    await Promise.all(oldUrls.filter(url=>url && url!==product.defaultImage).map(deleteCloudinaryImage));

    res.json({
      success: true,
      message: "Product updated successfully",
      product: updated,
    });
  } catch (error) {
    await Promise.all(newUrls.map(deleteCloudinaryImage));
    return sendError(res, error, "updateProduct");
  }
};

export const deleteProduct = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Product not found" });
    }
    const product = await Product.findById(req.params.id);

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    product.isActive = false;
    product.archivedAt ??= new Date();
    await product.save();
    await publicCache.invalidate("catalog","search");

    res.json({ message: "Product deleted successfully" });
  } catch (error) {
    console.log("Error in deleteProduct controller", error.message);
    res.status(500).json({ message: "Server error" });
  }
};

export const toggleFeaturedProduct = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Product not found" });
    }
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }
    product.isFeatured = !product.isFeatured;
    const updatedProduct = await product.save();
    await publicCache.invalidate("catalog","search");
    res.json(updatedProduct);
  } catch (error) {
    console.log("Error in toggleFeaturedProduct controller", error.message);
    res.status(500).json({ message: "Server error" });
  }
};
