import mongoose from "mongoose";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import AppError from "../utils/AppError.js";

const FREE_SHIPPING_ABOVE = 1999; // rupees
const SHIPPING_FEE = 99;
const MAX_QTY_PER_ITEM = 10;
const HEX24 = /^[0-9a-fA-F]{24}$/;

const NEXT_STATUS = {
  Processing: ["Shipped", "Cancelled"],
  Shipped: ["Out for Delivery"],
  "Out for Delivery": ["Delivered"],
};

const RETURN_WINDOW_DAYS = 7;

const RETURN_RULES = {
  approve: { from: "Requested", to: "Approved" },
  reject: { from: "Requested", to: "Rejected" },
  refund: { from: "Approved", to: "Refunded" },
};

const restoreStock = (items) =>
  Promise.all(
    items.map((item) =>
      Product.updateOne({ _id: item.product }, { $inc: { stock: item.quantity } })
    )
  );

// Finds an order the current user may see. Others get 404 so we don't reveal that it exists.
const findOrder = async (req, { ownerOnly = false } = {}) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new AppError("Invalid order id", 400);
  const order = await Order.findById(req.params.id);
  const isOwner = order && order.user.equals(req.user._id);
  const isAdmin = req.user.role === "admin";
  if (!order || (!isOwner && !(isAdmin && !ownerOnly))) throw new AppError("Order not found", 404);
  return order;
};

// POST /api/orders
export const createOrder = async (req, res) => {
  const { orderItems, shippingAddress, paymentMethod } = req.body ?? {};

  if (!Array.isArray(orderItems) || orderItems.length === 0) {
    throw new AppError("Your cart is empty", 400);
  }

  // validate each line and merge duplicates of the same product
  const quantities = new Map();
  for (const line of orderItems) {
    const id = String(line.product).toLowerCase();
    const qty = Number(line.quantity);
    if (!HEX24.test(id) || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_ITEM) {
      throw new AppError(
        `Each item needs a valid product and a quantity between 1 and ${MAX_QTY_PER_ITEM}`,
        400
      );
    }
    quantities.set(id, (quantities.get(id) || 0) + qty);
  }

  // prices always come from the database, never from the request
  const products = await Product.find({ _id: { $in: [...quantities.keys()] } });
  if (products.length !== quantities.size) {
    throw new AppError("One or more products no longer exist", 404);
  }

  const items = products.map((p) => ({
    product: p._id,
    name: p.name,
    image: p.images?.[0]?.url,
    price: p.finalPrice,
    quantity: quantities.get(String(p._id)),
  }));

  const reserved = [];
  try {
    // reserve stock one product at a time; the condition prevents going below zero
    for (const item of items) {
      const result = await Product.updateOne(
        { _id: item.product, stock: { $gte: item.quantity } },
        { $inc: { stock: -item.quantity } }
      );
      if (result.modifiedCount === 0) {
        throw new AppError(`Not enough stock for ${item.name}`, 400);
      }
      reserved.push(item);
    }

    const itemsPrice = items.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const shippingPrice = itemsPrice >= FREE_SHIPPING_ABOVE ? 0 : SHIPPING_FEE;

    const order = await Order.create({
      user: req.user._id,
      orderItems: items,
      shippingAddress,
      paymentMethod: paymentMethod === "Razorpay" ? "Razorpay" : "COD",
      itemsPrice,
      shippingPrice,
      totalPrice: itemsPrice + shippingPrice,
    });

    res.status(201).json({ success: true, order });
  } catch (error) {
    await restoreStock(reserved); // undo any reservation if something failed
    throw error;
  }
};

// GET /api/orders/my
export const getMyOrders = async (req, res) => {
  const orders = await Order.find({ user: req.user._id }).sort({ createdAt: -1 });
  res.json({ success: true, count: orders.length, orders });
};

// GET /api/orders/:id  (owner or admin)
export const getOrderById = async (req, res) => {
  const order = await findOrder(req);
  await order.populate("user", "name email");
  res.json({ success: true, order });
};

// PUT /api/orders/:id/cancel  (owner, only while Processing)
export const cancelOrder = async (req, res) => {
  const order = await findOrder(req, { ownerOnly: true });

  // the status check and the update happen in ONE database operation,
  // so two quick clicks can't restore the stock twice
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, orderStatus: "Processing" },
    { orderStatus: "Cancelled", cancelledAt: new Date() },
    { new: true }
  );
  if (!updated) {
    throw new AppError(`Order cannot be cancelled once it is ${order.orderStatus}`, 400);
  }

  await restoreStock(updated.orderItems);
  res.json({ success: true, order: updated });
};

// GET /api/orders?status=&returns=true&page=&limit=  (admin)
export const getAllOrders = async (req, res) => {
  const { status, returns } = req.query;
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.min(Number(req.query.limit) || 20, 100);

  const filter = {};
  if (status) filter.orderStatus = status;
  if (returns === "true") filter["returnRequest.status"] = { $ne: "None" };

  const total = await Order.countDocuments(filter);
  const orders = await Order.find(filter)
    .populate("user", "name email")
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  res.json({ success: true, total, page, pages: Math.ceil(total / limit), count: orders.length, orders });
};

// PUT /api/orders/:id/status  { "status": "Shipped" }  (admin)
export const updateOrderStatus = async (req, res) => {
  const { status } = req.body ?? {};
  const order = await findOrder(req);

  const allowed = NEXT_STATUS[order.orderStatus] || [];
  if (!allowed.includes(status)) {
    throw new AppError(`Cannot change status from ${order.orderStatus} to ${status}`, 400);
  }

  order.orderStatus = status;
  if (status === "Delivered") {
    order.deliveredAt = new Date();
    if (order.paymentMethod === "COD") order.paymentStatus = "Paid"; // cash collected on delivery
  }
  if (status === "Cancelled") order.cancelledAt = new Date();
  await order.save();

  if (status === "Cancelled") await restoreStock(order.orderItems);
  res.json({ success: true, order });
};

// POST /api/orders/:id/return  { "reason": "..." }  (owner, delivered orders within the window)
export const requestReturn = async (req, res) => {
  const reason = req.body?.reason?.trim();
  if (!reason) throw new AppError("Please give a reason for the return", 400);

  const order = await findOrder(req, { ownerOnly: true });
  if (order.orderStatus !== "Delivered") {
    throw new AppError("Only delivered orders can be returned", 400);
  }
  const daysSince = (Date.now() - order.deliveredAt) / (1000 * 60 * 60 * 24);
  if (daysSince > RETURN_WINDOW_DAYS) {
    throw new AppError(`Return window of ${RETURN_WINDOW_DAYS} days has passed`, 400);
  }
  if (order.returnRequest.status !== "None") {
    throw new AppError("A return has already been requested for this order", 400);
  }

  order.returnRequest = { status: "Requested", reason, requestedAt: new Date() };
  await order.save();
  res.json({ success: true, order });
};

// PUT /api/orders/:id/return  { "action": "approve" | "reject" | "refund" }  (admin)
export const handleReturn = async (req, res) => {
  const action = req.body?.action;
  const rule = Object.hasOwn(RETURN_RULES, action) ? RETURN_RULES[action] : null;
  if (!rule) throw new AppError("Action must be approve, reject or refund", 400);

  const order = await findOrder(req);
  if (order.returnRequest.status !== rule.from) {
    throw new AppError(`Cannot ${action} a return that is ${order.returnRequest.status}`, 400);
  }

  order.returnRequest.status = rule.to;
  if (rule.to === "Refunded") {
    // the real money refund through Razorpay comes in Milestone 10
    if (order.paymentStatus === "Paid") order.paymentStatus = "Refunded";
    await restoreStock(order.orderItems); // returned goods go back on the shelf
  }
  await order.save();
  res.json({ success: true, order });
};