import express from "express";
import {
  createOrder,
  getMyOrders,
  getOrderById,
  cancelOrder,
  requestReturn,
  getAllOrders,
  updateOrderStatus,
  handleReturn,
} from "../controllers/orderController.js";
import { protect, authorizeRoles } from "../middleware/authMiddleware.js";

const router = express.Router();

router.use(protect);

router.post("/", createOrder);
router.get("/my", getMyOrders);
router.get("/", authorizeRoles("admin"), getAllOrders);
router.get("/:id", getOrderById);
router.put("/:id/cancel", cancelOrder);
router.post("/:id/return", requestReturn);
router.put("/:id/status", authorizeRoles("admin"), updateOrderStatus);
router.put("/:id/return", authorizeRoles("admin"), handleReturn);

export default router;