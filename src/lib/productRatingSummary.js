import ProductReview from "../models/productReview.model.js";

export async function withRatingSummaries(products) {
  if (!products.length) return products;
  const summaries = await ProductReview.aggregate([
    { $match: { product: { $in: products.map(product => product._id) } } },
    { $group: { _id: "$product", reviewCount: { $sum: 1 }, averageRating: { $avg: "$rating" } } },
  ]);
  const byProduct = new Map(summaries.map(summary => [String(summary._id), summary]));
  return products.map(product => {
    const summary = byProduct.get(String(product._id));
    return summary ? {
      ...product, reviewCount: summary.reviewCount, averageRating: summary.averageRating,
    } : product;
  });
}
